import {Command, flags} from '@heroku-cli/command'
import {Args, ux} from '@oclif/core'
import {
  type Consumer, IS_CONTROL, MultipleErrors, ProtocolError, protocolErrors, type RecordsBatch, ResponseError,
} from '@platformatic/kafka'
import {setTimeout as delay} from 'node:timers/promises'

import {withCluster} from '../../../lib/clusters.js'
import debug from '../../../lib/debug.js'
import * as kafka from '../../../lib/kafka.js'
import {Addon, clusterConfig} from '../../../lib/shared.js'

const CLIENT_ID = 'heroku-tail-consumer'
const MAX_LENGTH = 80
const MAX_WAIT_MS = 500
const PARTITION_MAX_BYTES = 1024 * 1024
const LEADER_RETRY_DELAY_MS = 250
const LEADER_ERROR_CODES = new Set([
  protocolErrors.FENCED_LEADER_EPOCH.code,
  protocolErrors.LEADER_NOT_AVAILABLE.code,
  protocolErrors.NOT_LEADER_OR_FOLLOWER.code,
  protocolErrors.UNKNOWN_LEADER_EPOCH.code,
])

type FetchResponse = Awaited<ReturnType<Consumer['fetch']>>

function lastAttemptError(error: unknown): unknown {
  while (error instanceof MultipleErrors && !(error instanceof ResponseError)) {
    error = error.errors.at(-1)
  }

  return error
}

function isLeaderError(error: unknown): boolean {
  if (error instanceof ProtocolError) return LEADER_ERROR_CODES.has(error.apiCode)
  return error instanceof ResponseError && error.errors.length > 0 && error.errors.every(cause => isLeaderError(cause))
}

function ignoreLeaderError(error: unknown) {
  if (!isLeaderError(lastAttemptError(error))) throw error
}

function recoverFetch(error: unknown) {
  const failure = lastAttemptError(error)
  if (isLeaderError(failure)) return {expired: [], refreshMetadata: true}
  if (!(failure instanceof ResponseError)) throw error

  const response = failure.response as FetchResponse | undefined
  if (response?.errorCode !== 0 || !Array.isArray(response.responses)) throw error

  const failed = response.responses.flatMap(({partitions}) => partitions.filter(({errorCode}) => errorCode !== 0))
  const outOfRange = protocolErrors.OFFSET_OUT_OF_RANGE.code
  if (failed.length === 0 || failed.some(({errorCode}) => errorCode !== outOfRange && !LEADER_ERROR_CODES.has(errorCode))) throw error

  // A rejected fetch can contain records from healthy partitions that the client
  // has not filtered for aborted transactions. Fetch those partitions again.
  return {
    expired: failed.filter(({errorCode}) => errorCode === outOfRange).map(({partitionIndex}) => partitionIndex),
    refreshMetadata: failed.some(({errorCode}) => LEADER_ERROR_CODES.has(errorCode)),
  }
}

async function resetExpiredOffsets(consumer: Consumer, topic: string, partitions: number[], offsets: bigint[]) {
  const latest = await consumer.listOffsets({partitions: {[topic]: partitions}, topics: [topic]}).catch(ignoreLeaderError)
  if (!latest) return false

  const newOffsets = latest.get(topic)!
  for (const partition of partitions) offsets[partition] = newOffsets[partition]
  return true
}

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
      if (isControl) continue
      const {value} = record
      if (value === null || value === undefined) {
        ux.stdout(`${topic} ${partition} ${offset} 0 NULL`)
      } else {
        ux.stdout(`${topic} ${partition} ${offset} ${value.length} ${value.toString('utf8', 0, Math.min(value.length, maxLength))}`)
      }
    }

    // Read-committed fetches can return an aborted batch with no visible records.
    const nextOffset = batch.firstOffset + BigInt(batch.lastOffsetDelta) + 1n
    if (nextOffset > offsets[partition]) offsets[partition] = nextOffset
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
      const stopTailing = () => stop.abort()
      process.once('SIGINT', stopTailing)

      try {
        let refreshMetadata = false
        while (!stop.signal.aborted) {
          if (refreshMetadata) {
            // eslint-disable-next-line no-await-in-loop
            await delay(LEADER_RETRY_DELAY_MS)
            if (stop.signal.aborted) break
          }

          // eslint-disable-next-line no-await-in-loop
          const metadata = await consumer.metadata({forceUpdate: refreshMetadata, topics: [topicName]}).catch(ignoreLeaderError)
          refreshMetadata = false
          if (!metadata) {
            refreshMetadata = true
            continue
          }

          const topic = metadata.topics.get(topicName)!
          const partitionsByLeader = new Map<number, number[]>()
          for (const [partition, {leader}] of topic.partitions.entries()) {
            if (leader < 0) {
              refreshMetadata = true
              continue
            }

            partitionsByLeader.set(leader, [...(partitionsByLeader.get(leader) ?? []), partition])
          }

          // eslint-disable-next-line no-await-in-loop
          const recoveries = await Promise.all([...partitionsByLeader].map(async ([node, partitions]) => {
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
              debug(error)
              return recoverFetch(error)
            }
          }))

          // Direct fetch retries can keep using the old leader. Regroup with fresh
          // topic metadata on the next iteration, keeping every partition's offset.
          refreshMetadata ||= recoveries.some(recovery => recovery?.refreshMetadata)
          const expired = recoveries.flatMap(recovery => recovery?.expired ?? [])
          if (expired.length > 0 && !stop.signal.aborted) {
            // eslint-disable-next-line no-await-in-loop
            const reset = await resetExpiredOffsets(consumer, topicName, expired, offsets)
            refreshMetadata ||= !reset
          }
        }
      } catch (error) {
        debug(error)
        await consumer.close(true).catch(debug)
        this.error(`Could not read from topic: ${kafka.errorMessage(error)}`)
      } finally {
        process.removeListener('SIGINT', stopTailing)
      }

      await consumer.close().catch(debug)
    })
  }
}
