import {Command, flags} from '@heroku-cli/command'
import {Args} from '@oclif/core'

import {withCluster} from '../../../lib/clusters.js'
import debug from '../../../lib/debug.js'
import * as kafka from '../../../lib/kafka.js'
import {Addon, clusterConfig} from '../../../lib/shared.js'

const CLIENT_ID = 'heroku-write-producer'

export default class TopicsWrite extends Command {
  static args = {
    topic: Args.string({description: 'topic name', required: true}),
    message: Args.string({description: 'message to write', required: true}),
    cluster: Args.string({description: 'cluster to operate on', required: false}),
  }
  static description = 'writes a message to a Kafka topic'
  static examples = [
    '$ heroku kafka:topics:write page_visits "1441025138,www.example.com,192.168.2.13"',
    '$ heroku kafka:topics:write page_visits "1441025138,www.example.com,192.168.2.13" kafka-aerodynamic-32763',
  ]
  static flags = {
    app: flags.app({required: true}),
    remote: flags.remote(),
    key: flags.string({description: 'the key for this message'}),
    partition: flags.string({description: 'the partition to write to'}),
  }
  static topic = 'kafka'

  async run() {
    const {args, flags} = await this.parse(TopicsWrite)

    await withCluster(this.heroku, flags.app, args.cluster, async (addon: Addon) => {
      const {body: appConfig}: any = await this.heroku.get(`/apps/${flags.app}/config-vars`)
      const {body: attachment}: any = await this.heroku.get(
        `/apps/${flags.app}/addon-attachments/${addon.name}`,
        {headers: {'accept-inclusion': 'config_vars'}},
      )
      const config = clusterConfig(attachment, appConfig)
      const producer = kafka.kafkaClient.createProducer(config, CLIENT_ID)

      try {
        // Connect and fetch cluster metadata up front, so connection problems are
        // reported separately from produce errors.
        await producer.metadata({topics: []})
      } catch (error) {
        debug(error)
        await producer.close(true).catch(debug)
        this.error('Could not connect to kafka')
      }

      let topicName = args.topic
      if (config.prefix && !topicName.startsWith(config.prefix)) {
        topicName = config.prefix + topicName
      }

      const partition = Number.parseInt(flags.partition, 10) || 0
      const {key} = flags

      // The producer silently wraps an out-of-range partition (partition % count), so
      // check it first rather than writing to a different partition than requested.
      if (flags.partition !== undefined) {
        let partitionsCount: number
        try {
          partitionsCount = (await producer.metadata({topics: [topicName]})).topics.get(topicName)!.partitionsCount
        } catch (error) {
          debug(error)
          await producer.close(true).catch(debug)
          this.error(`Could not write to topic: ${kafka.errorMessage(error)}`)
        }

        if (partition < 0 || partition >= partitionsCount) {
          await producer.close().catch(debug)
          this.error(`Partition ${flags.partition} does not exist; the topic has ${partitionsCount} partition${partitionsCount === 1 ? '' : 's'}`)
        }
      }

      try {
        // send() rejects if the broker returns an error for the message, so a failed
        // write exits non-zero instead of being dropped silently.
        await producer.send({
          messages: [{
            key, partition, topic: topicName, value: args.message,
          }],
        })
      } catch (error) {
        debug(error)
        this.error(`Could not write to topic: ${kafka.errorMessage(error)}`)
      } finally {
        await producer.close().catch(debug)
      }
    })
  }
}
