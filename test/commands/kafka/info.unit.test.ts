import nock from 'nock'
import {
  afterEach, beforeEach, describe, expect, it,
} from 'vitest'

import Info from '../../../src/commands/kafka/info.js'
import {runCommand} from '../../helpers/run-command.js'

const VERSION = 'v0'

describe('kafka:info', () => {
  let kafka: nock.Scope

  const infoUrl = (cluster: string): string => `/data/kafka/${VERSION}/clusters/${cluster}`

  beforeEach(() => {
    kafka = nock('https://api.data.heroku.com:443')
  })

  afterEach(() => {
    nock.cleanAll()
  })

  describe('with 0 clusters', () => {
    it('shows empty state', async () => {
      const api = nock('https://api.heroku.com:443')
      .get('/apps/myapp/addon-attachments')
      .reply(200, [])
      .get('/apps/myapp/addon-attachments')
      .reply(200, [])

      const {stdout} = await runCommand(Info, ['--app', 'myapp'])
      expect(stdout).toContain('myapp has no heroku-kafka clusters.')
      api.done()
      kafka.done()
    })
  })

  describe('with 2 clusters', () => {
    const plan = {name: 'heroku-kafka:beta-3'}
    const addon_service = {name: 'heroku-kafka'}
    const attachments = [
      {
        addon: {
          addon_service, id: '00000000-0000-0000-0000-000000000000', name: 'kafka-1', plan,
        }, name: 'KAFKA',
      },
      {
        addon: {
          addon_service, id: '00000000-0000-0000-0000-000000000000', name: 'kafka-1', plan,
        }, name: 'HEROKU_KAFKA_COBALT',
      },
      {
        addon: {
          addon_service, id: '00000000-0000-0000-0000-000000000001', name: 'kafka-2', plan,
        }, name: 'HEROKU_KAFKA_PURPLE',
      },
    ]
    const clusterA = {
      addon: {name: 'kafka-1'},
      bytes_in_per_sec: 0,
      bytes_out_per_sec: 0,
      created_at: '2016-11-14T14:26:20.245+00:00',
      customer_encryption_key: 'arn:aws:kms:us-east-1:123456789012:key/a1b23c4d-a1b2-c3d4-e5f6-a1b2c3d4e5f6',
      limits: {},
      messages_in_per_sec: 0,
      partition_replica_count: 132,
      robot: {is_robot: false},
      state: {message: 'available'},
      topics: ['__consumer_offsets', 'messages'],
      version: ['0.10.0.0'],
    }
    const clusterB = {
      addon: {name: 'kafka-2'},
      bytes_in_per_sec: 0,
      bytes_out_per_sec: 0,
      created_at: '2016-11-14T14:26:20.245+00:00',
      limits: {max_partition_replica_count: 32, max_topics: 10},
      messages_in_per_sec: 0,
      partition_replica_count: 12,
      robot: {is_robot: false},
      state: {message: 'available'},
      topics: ['__consumer_offsets', 'messages'],
      version: ['0.10.0.0'],
    }

    it('shows kafka info', async () => {
      const api = nock('https://api.heroku.com:443')
      .get('/apps/myapp/addon-attachments')
      .times(2)
      .reply(200, attachments)

      kafka
      .get(infoUrl('00000000-0000-0000-0000-000000000000')).reply(200, clusterA)
      .get(infoUrl('00000000-0000-0000-0000-000000000001')).reply(200, clusterB)

      const {stdout} = await runCommand(Info, ['--app', 'myapp'])
      expect(stdout).toContain('KAFKA_URL, HEROKU_KAFKA_COBALT_URL')
      expect(stdout).toMatch(/Plan:\s+heroku-kafka:beta-3/)
      expect(stdout).toMatch(/Status:\s+available/)
      expect(stdout).toMatch(/Version:\s+0\.10\.0\.0/)
      expect(stdout).toContain('1 topic')
      expect(stdout).toContain('Customer Encryption Key')
      expect(stdout).toContain('arn:aws:kms:us-east-1:123456789012:key/a1b23c4d-a1b2-c3d4-e5f6-a1b2c3d4e5f6')
      expect(stdout).toMatch(/Add-on:\s+kafka-1/)
      expect(stdout).toContain('HEROKU_KAFKA_PURPLE_URL')
      expect(stdout).toContain('1 / 10 topics')
      expect(stdout).toContain('12 / 32 partition replicas')
      expect(stdout).toMatch(/Add-on:\s+kafka-2/)
      api.done()
      kafka.done()
    })

    it('shows kafka info for single cluster when arg sent in', async () => {
      const api = nock('https://api.heroku.com:443')
      .post('/actions/addon-attachments/resolve')
      .reply(200, [{
        addon: {id: '00000000-0000-0000-0000-000000000001', name: 'kafka-2', plan},
        app: {name: 'myapp'},
        name: 'HEROKU_KAFKA_PURPLE',
      }])
      .get('/apps/myapp/addon-attachments')
      .reply(200, attachments)

      kafka
      .get(infoUrl('00000000-0000-0000-0000-000000000001'))
      .reply(200, clusterB)

      const {stdout} = await runCommand(Info, ['kafka-2', '--app', 'myapp'])
      expect(stdout).toContain('HEROKU_KAFKA_PURPLE_URL')
      expect(stdout).toMatch(/Plan:\s+heroku-kafka:beta-3/)
      expect(stdout).toMatch(/Status:\s+available/)
      expect(stdout).toContain('1 / 10 topics')
      expect(stdout).toContain('12 / 32 partition replicas')
      expect(stdout).toMatch(/Add-on:\s+kafka-2/)
      expect(stdout).not.toContain('kafka-1')
      api.done()
      kafka.done()
    })

    it('shows warning for 404', async () => {
      const api = nock('https://api.heroku.com:443')
      .get('/apps/myapp/addon-attachments')
      .reply(200, attachments)
      .get('/apps/myapp/addon-attachments')
      .reply(200, attachments)

      kafka
      .get(infoUrl('00000000-0000-0000-0000-000000000000')).reply(404)
      .get(infoUrl('00000000-0000-0000-0000-000000000001')).reply(200, clusterB)

      const {stderr, stdout} = await runCommand(Info, ['--app', 'myapp'])
      expect(stdout).toContain('HEROKU_KAFKA_PURPLE_URL')
      expect(stdout).toContain('kafka-2')
      expect(stdout).not.toContain('kafka-1')
      expect(stderr).toContain('kafka-1 is not yet provisioned')
      expect(stderr).toContain('Run heroku kafka:wait')
      api.done()
      kafka.done()
    })
  })
})
