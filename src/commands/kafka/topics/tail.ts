import {Command, flags} from '@heroku-cli/command'
import {Args, ux} from '@oclif/core'
import {findErrorBy, IS_CONTROL, type RecordsBatch} from '@platformatic/kafka'

import {withCluster} from '../../../lib/clusters.js'
import debug from '../../../lib/debug.js'
import * as kafka from '../../../lib/kafka.js'
import {Addon, clusterConfig} from '../../../lib/shared.js'

const CLIENT_ID = 'heroku-tail-consumer'
const MAX_LENGTH = 80
const MAX_WAIT_MS = 500
const PARTITION_MAX_BYTES = 1024 * 1024

// Prints each message at or after offsets[partition] and advances offsets[partition],
// in the same `<topic> <partition> <offset> <length> <value>` format as before.
function printBatches(topic: string, partition: number, batches: RecordsBatch[], offsets: bigint[], maxLength: number) {
  for (const batch of batches) {
    // Transaction markers are not messages. (IS_CONTROL is a bit in the batch attributes.)
    // eslint-disable-next-line no-bitwise
    const isControl = (batch.attributes & IS_CONTROL) !== 0
    for (const record of batch.records) {
      const offset = batch.firstOffset + BigInt(record.offsetDelta)
      // A fetch can return a batch that starts before the requested offset.
      if (offset < offsets[partition]) continue
      offsets[partition] = offset + 1n
      if (isControl) continue
      const {value} = record
      if (value === null || value === undefined) {
        ux.stdout(`${topic} ${partition} ${offset} 0 NULL`)
      } else {
        ux.stdout(`${topic} ${partition} ${offset} ${value.length} ${value.toString('utf8', 0, Math.min(value.length, maxLength))}`)
      }
    }
  }
}

export default class TopicsTail extends Command {
  static args = {
    topic: Args.string({description: 'topic name', required: true}),
    cluster: Args.string({description: 'cluster to operate on', required: false}),
  }
  static description = 'tails a topic in Kafka'
  static examples = [
    '$ heroku kafka:topics:tail page-visits',
    '$ heroku kafka:topics:tail page-visits kafka-aerodynamic-32763',
    '$ heroku kafka:topics:tail page-visits --max-length 200',
  ]
  static flags = {
    app: flags.app({required: true}),
    remote: flags.remote(),
    'max-length': flags.string({description: 'number of characters per message to output'}),
  }
  static topic = 'kafka'

  async run() {
    const {args, flags} = await this.parse(TopicsTail)

    await withCluster(this.heroku, flags.app, args.cluster, async (addon: Addon) => {
      const {body: appConfig}: any = await this.heroku.get(`/apps/${flags.app}/config-vars`)
      const {body: attachment}: any = await this.heroku.get(
        `/apps/${flags.app}/addon-attachments/${addon.name}`,
        {headers: {'accept-inclusion': 'config_vars'}},
      )
      const config = clusterConfig(attachment, appConfig)
      const consumer = kafka.kafkaClient.createConsumer(config, CLIENT_ID)

      try {
        await consumer.metadata({topics: []})
      } catch (error) {
        debug(error)
        await consumer.close(true).catch(debug)
        this.error('Could not connect to kafka')
      }

      let topicName = args.topic
      if (config.prefix && !topicName.startsWith(config.prefix)) {
        topicName = config.prefix + topicName
      }

      // Start at the end of every partition, like the old SimpleConsumer did. Reading
      // with metadata + listOffsets + fetch, rather than consume(), means no consumer
      // group is joined, so this works on multi-tenant plans without creating one.
      let offsets: bigint[]
      try {
        offsets = [...(await consumer.listOffsets({topics: [topicName]})).get(topicName)!]
      } catch (error) {
        debug(error)
        await consumer.close(true).catch(debug)
        this.error(`Could not subscribe to topic: ${kafka.errorMessage(error)}`)
      }

      const maxLength = Number.parseInt(flags['max-length'] || '', 10) || MAX_LENGTH
      // tail is meant to keep going until the user hits Ctrl-C
      const stop = new AbortController()
      process.once('SIGINT', () => stop.abort())

      try {
        while (!stop.signal.aborted) {
          // Metadata is cached by the client and refreshed after leader changes.
          // eslint-disable-next-line no-await-in-loop
          const topic = (await consumer.metadata({topics: [topicName]})).topics.get(topicName)!
          const partitionsByLeader = new Map<number, number[]>()
          for (const [partition, {leader}] of topic.partitions.entries()) {
            partitionsByLeader.set(leader, [...(partitionsByLeader.get(leader) ?? []), partition])
          }

          // eslint-disable-next-line no-await-in-loop
          await Promise.all([...partitionsByLeader].map(async ([node, partitions]) => {
            try {
              const response = await consumer.fetch({
                maxWaitTime: MAX_WAIT_MS,
                node,
                topics: [{
                  partitions: partitions.map(partition => ({
                    currentLeaderEpoch: -1,
                    fetchOffset: offsets[partition],
                    lastFetchedEpoch: -1,
                    partition,
                    partitionMaxBytes: PARTITION_MAX_BYTES,
                  })),
                  topicId: topic.id,
                }],
              })
              for (const {partitionIndex, records} of response.responses.flatMap(r => r.partitions)) {
                printBatches(args.topic, partitionIndex, records ?? [], offsets, maxLength)
              }
            } catch (error) {
              // Messages were deleted by retention before we read them: skip to the end.
              if (!findErrorBy(error as Error, 'apiId', 'OFFSET_OUT_OF_RANGE')) {
                // Leader moves and network errors were already retried by fetch().
                throw error
              }

              debug(error)
              const latest = (await consumer.listOffsets({topics: [topicName]})).get(topicName)!
              for (const partition of partitions) offsets[partition] = latest[partition]
            }
          }))
        }
      } catch (error) {
        debug(error)
        await consumer.close(true).catch(debug)
        this.error(`Could not read from topic: ${kafka.errorMessage(error)}`)
      }

      await consumer.close().catch(debug)
    })
  }
}
