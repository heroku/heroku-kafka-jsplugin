import nock from 'nock'
import sinon from 'sinon'
import {
  afterEach, beforeEach, describe, expect, it,
} from 'vitest'

import TopicsWrite from '../../../../src/commands/kafka/topics/write.js'
import {kafkaClient} from '../../../../src/lib/kafka.js'
import {runCommand} from '../../../helpers/run-command.js'

const CONFIG_VARS = ['KAFKA_URL', 'KAFKA_TRUSTED_CERT', 'KAFKA_CLIENT_CERT', 'KAFKA_CLIENT_CERT_KEY', 'KAFKA_PREFIX']

function stubApi(api: nock.Scope, prefix?: string) {
  const attachment = {
    addon: {id: '00000000-0000-0000-0000-000000000000', name: 'kafka-1', plan: {name: 'heroku-kafka:basic-0'}},
    config_vars: prefix ? CONFIG_VARS : CONFIG_VARS.slice(0, 4),
    name: 'KAFKA',
  }
  api.get('/apps/myapp/addon-attachments').reply(200, [attachment])
  api.get('/apps/myapp/addon-attachments/kafka-1').reply(200, attachment)
  api.get('/apps/myapp/config-vars').reply(200, {
    KAFKA_CLIENT_CERT: 'client-cert',
    KAFKA_CLIENT_CERT_KEY: 'client-key',
    KAFKA_PREFIX: prefix,
    KAFKA_TRUSTED_CERT: 'cert',
    KAFKA_URL: 'kafka+ssl://broker1:9096,kafka+ssl://broker2:9096',
  })
}

describe('kafka:topics:write', () => {
  let api: nock.Scope
  let sandbox: sinon.SinonSandbox
  let producer: any
  let createProducerStub: sinon.SinonStub

  beforeEach(() => {
    api = nock('https://api.heroku.com:443')
    sandbox = sinon.createSandbox()

    producer = {
      close: sandbox.stub().resolves(),
      metadata: sandbox.stub().callsFake(async ({topics}: {topics: string[]}) => ({
        topics: new Map(topics.map(topic => [topic, {partitionsCount: 3}])),
      })),
      send: sandbox.stub().resolves({offsets: [{offset: 0n, partition: 0, topic: 'my-topic'}]}),
    }
    createProducerStub = sandbox.stub(kafkaClient, 'createProducer').returns(producer)
  })

  afterEach(() => {
    nock.cleanAll()
    sandbox.restore()
  })

  it('requires an app flag', async () => {
    const {error} = await runCommand(TopicsWrite, ['my-topic', 'my-message'])
    expect(error?.message).toContain('Missing required flag app')
  })

  it('requires a topic argument', async () => {
    const {error} = await runCommand(TopicsWrite, ['--app', 'myapp'])
    expect(error?.message).toContain('Missing 2 required args')
    expect(error?.message).toContain('topic')
    expect(error?.message).toContain('message')
  })

  it('requires a message argument', async () => {
    const {error} = await runCommand(TopicsWrite, ['my-topic', '--app', 'myapp'])
    expect(error?.message).toContain('Missing 1 required arg')
  })

  it('sends a message to a topic', async () => {
    stubApi(api)

    const {error} = await runCommand(TopicsWrite, ['my-topic', 'hello world', '--app', 'myapp'])

    expect(error).toBeUndefined()
    expect(createProducerStub.firstCall.args[0]).toMatchObject({
      clientCert: 'client-cert', clientCertKey: 'client-key', trustedCert: 'cert',
    })
    expect(producer.send.calledOnce).to.be.true
    expect(producer.send.firstCall.args[0]).toStrictEqual({
      messages: [{
        key: undefined, partition: 0, topic: 'my-topic', value: 'hello world',
      }],
    })
    expect(producer.close.calledOnce).to.be.true
  })

  it('sends the key and partition, and adds the multi-tenant prefix', async () => {
    stubApi(api, 'tenant-1.')

    await runCommand(TopicsWrite, ['my-topic', 'hello', '--app', 'myapp', '--key', 'k1', '--partition', '2'])

    expect(producer.send.firstCall.args[0].messages).toStrictEqual([
      {
        key: 'k1', partition: 2, topic: 'tenant-1.my-topic', value: 'hello',
      },
    ])
  })

  it('rejects a partition that does not exist instead of letting the producer wrap it', async () => {
    stubApi(api)

    const {error} = await runCommand(TopicsWrite, ['my-topic', 'hello', '--app', 'myapp', '--partition', '5'])

    expect(error?.message).toContain('Partition 5 does not exist; the topic has 3 partitions')
    expect(producer.metadata.lastCall.args[0]).toStrictEqual({topics: ['my-topic']})
    expect(producer.send.called).to.be.false
    expect(producer.close.calledOnce).to.be.true
  })

  it('accepts the last partition of the topic', async () => {
    stubApi(api)

    const {error} = await runCommand(TopicsWrite, ['my-topic', 'hello', '--app', 'myapp', '--partition', '2'])

    expect(error).toBeUndefined()
    expect(producer.send.firstCall.args[0].messages[0].partition).toBe(2)
  })

  it('handles connection errors', async () => {
    producer.metadata.rejects(new Error('connection failed'))
    stubApi(api)

    const {error} = await runCommand(TopicsWrite, ['my-topic', 'hello world', '--app', 'myapp'])
    expect(error?.message).toContain('Could not connect to kafka')
    expect(producer.send.called).to.be.false
  })

  it('fails with the broker error instead of dropping the message', async () => {
    // @platformatic/kafka wraps broker errors in MultipleErrors
    producer.send.rejects(Object.assign(new Error('Producing messages failed.'), {
      errors: [new Error('Unknown topic my-topic.')],
    }))
    stubApi(api)

    const {error} = await runCommand(TopicsWrite, ['my-topic', 'hello world', '--app', 'myapp'])
    expect(error?.message).toContain('Could not write to topic: Unknown topic my-topic.')
    expect(error?.oclif?.exit).toBe(2)
    expect(producer.close.calledOnce).to.be.true
  })
})
