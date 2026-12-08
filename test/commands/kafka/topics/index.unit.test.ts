import nock from 'nock'
import {
  afterEach, beforeEach, describe, expect, it,
} from 'vitest'

import Topics from '../../../../src/commands/kafka/topics/index.js'
import {runCommand} from '../../../helpers/run-command.js'

const VERSION = 'v0'

describe('kafka:topics', () => {
  let kafka: nock.Scope

  const topicsUrl = (cluster: string): string => `/data/kafka/${VERSION}/clusters/${cluster}/topics`

  beforeEach(() => {
    kafka = nock('https://api.data.heroku.com:443')
  })

  afterEach(() => {
    nock.cleanAll()
  })

  describe('with no topics in the cluster', () => {
    it('indicates there are no topics', async () => {
      const api = nock('https://api.heroku.com:443')
      .get('/apps/myapp/addon-attachments')
      .reply(200, [{
        addon: {
          id: '00000000-0000-0000-0000-000000000000',
          name: 'kafka-1',
          plan: {name: 'heroku-kafka:basic-0'},
        },
        name: 'KAFKA',
      }])

      kafka.get(topicsUrl('00000000-0000-0000-0000-000000000000')).reply(200, {
        attachment_name: 'HEROKU_KAFKA_BLUE_URL',
        limits: {
          max_topics: 10,
        },
        topics: [],
      })

      const {stdout} = await runCommand(Topics, ['--app', 'myapp'])
      expect(stdout).toContain('Kafka Topics on HEROKU_KAFKA_BLUE_URL')
      expect(stdout).toContain('No topics found on this Kafka cluster.')
      expect(stdout).toContain('Use heroku kafka:topics:create to create a topic (limit 10).')
      api.done()
      kafka.done()
    })

    it('ignores the __consumer_offsets topic', async () => {
      const api = nock('https://api.heroku.com:443')
      .get('/apps/myapp/addon-attachments')
      .reply(200, [{
        addon: {
          id: '00000000-0000-0000-0000-000000000000',
          name: 'kafka-1',
          plan: {name: 'heroku-kafka:basic-0'},
        },
        name: 'KAFKA',
      }])

      kafka.get(topicsUrl('00000000-0000-0000-0000-000000000000')).reply(200, {
        attachment_name: 'HEROKU_KAFKA_BLUE_URL',
        topics: [
          {bytes_in_per_second: 2, messages_in_per_second: 9.0, name: '__consumer_offsets'},
        ],
      })

      const {stdout} = await runCommand(Topics, ['--app', 'myapp'])
      expect(stdout).toContain('Kafka Topics on HEROKU_KAFKA_BLUE_URL')
      expect(stdout).toContain('No topics found on this Kafka cluster.')
      expect(stdout).toContain('Use heroku kafka:topics:create to create a topic.')
      api.done()
      kafka.done()
    })
  })

  describe('with some topics in the cluster', () => {
    it('displays information about these topics', async () => {
      const api = nock('https://api.heroku.com:443')
      .get('/apps/myapp/addon-attachments')
      .reply(200, [{
        addon: {
          id: '00000000-0000-0000-0000-000000000000',
          name: 'kafka-1',
          plan: {name: 'heroku-kafka:basic-0'},
        },
        name: 'KAFKA',
      }])

      kafka.get(topicsUrl('00000000-0000-0000-0000-000000000000')).reply(200, {
        attachment_name: 'HEROKU_KAFKA_BLUE_URL',
        limits: {
          max_topics: 10,
        },
        topics: [
          {bytes_in_per_second: 0, messages_in_per_second: 10.0, name: 'topic-1'},
          {bytes_in_per_second: 3, messages_in_per_second: 12.0, name: 'topic-2'},
        ],
      })

      const {stdout} = await runCommand(Topics, ['--app', 'myapp'])
      expect(stdout).toContain('Kafka Topics on HEROKU_KAFKA_BLUE_URL')
      expect(stdout).toContain('2 / 10 topics')
      expect(stdout).toContain('topic-1')
      expect(stdout).toContain('topic-2')
      expect(stdout).toContain('10/sec')
      expect(stdout).toContain('12/sec')
      api.done()
      kafka.done()
    })

    it('includes prefix information if one exists', async () => {
      const prefix = 'russian-12345.'
      const api = nock('https://api.heroku.com:443')
      .get('/apps/myapp/addon-attachments')
      .reply(200, [{
        addon: {
          id: '00000000-0000-0000-0000-000000000000',
          name: 'kafka-1',
          plan: {name: 'heroku-kafka:basic-0'},
        },
        name: 'KAFKA',
      }])

      kafka.get(topicsUrl('00000000-0000-0000-0000-000000000000')).reply(200, {
        attachment_name: 'HEROKU_KAFKA_BLUE_URL',
        limits: {
          max_topics: 10,
        },
        prefix,
        topics: [
          {bytes_in_per_second: 0, messages_in_per_second: 10.0, name: 'topic-1'},
          {bytes_in_per_second: 3, messages_in_per_second: 12.0, name: 'topic-2'},
        ],
      })

      const {stdout} = await runCommand(Topics, ['--app', 'myapp'])
      expect(stdout).toContain('Kafka Topics on HEROKU_KAFKA_BLUE_URL')
      expect(stdout).toContain(`2 / 10 topics; prefix: ${prefix}`)
      expect(stdout).toContain('topic-1')
      expect(stdout).toContain('topic-2')
      api.done()
      kafka.done()
    })

    it('omits information about the special __consumer_offsets topic', async () => {
      const api = nock('https://api.heroku.com:443')
      .get('/apps/myapp/addon-attachments')
      .reply(200, [{
        addon: {
          id: '00000000-0000-0000-0000-000000000000',
          name: 'kafka-1',
          plan: {name: 'heroku-kafka:basic-0'},
        },
        name: 'KAFKA',
      }])

      kafka.get(topicsUrl('00000000-0000-0000-0000-000000000000')).reply(200, {
        attachment_name: 'HEROKU_KAFKA_BLUE_URL',
        topics: [
          {bytes_in_per_second: 2, messages_in_per_second: 9.0, name: '__consumer_offsets'},
          {bytes_in_per_second: 0, messages_in_per_second: 10.0, name: 'topic-1'},
          {bytes_in_per_second: 3, messages_in_per_second: 12.0, name: 'topic-2'},
        ],
      })

      const {stdout} = await runCommand(Topics, ['--app', 'myapp'])
      expect(stdout).toContain('Kafka Topics on HEROKU_KAFKA_BLUE_URL')
      expect(stdout).toContain('topic-1')
      expect(stdout).toContain('topic-2')
      expect(stdout).not.toContain('__consumer_offsets')
      api.done()
      kafka.done()
    })
  })
})
