import {IS_CONTROL, ProtocolError} from '@platformatic/kafka'
import nock from 'nock'
import sinon from 'sinon'
import {
  afterEach, beforeEach, describe, expect, it,
} from 'vitest'

import TopicsTail from '../../../../src/commands/kafka/topics/tail.js'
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
    KAFKA_URL: 'kafka+ssl://broker:9096',
  })
}

const record = (offsetDelta: number, value: null | string) => ({offsetDelta, value: value === null ? null : Buffer.from(value)})
const fetchResponse = (partitionIndex: number, records: any[]) => ({responses: [{partitions: [{partitionIndex, records}], topicId: 'topic-id'}]})

describe('kafka:topics:tail', () => {
  let api: nock.Scope
  let sandbox: sinon.SinonSandbox
  let consumer: any

  beforeEach(() => {
    api = nock('https://api.heroku.com:443')
    sandbox = sinon.createSandbox()

    // Two partitions with different leaders, starting at offsets 5 and 7.
    consumer = {
      close: sandbox.stub().resolves(),
      fetch: sandbox.stub(),
      listOffsets: sandbox.stub().callsFake(async ({topics}) => new Map([[topics[0], [5n, 7n]]])),
      metadata: sandbox.stub().callsFake(async ({topics}) => ({
        topics: new Map(topics.map((t: string) => [t, {id: 'topic-id', partitions: [{leader: 1}, {leader: 2}]}])),
      })),
    }
    sandbox.stub(kafkaClient, 'createConsumer').returns(consumer)
  })

  afterEach(() => {
    nock.cleanAll()
    sandbox.restore()
  })

  // Answers each fetch with `responses` for the first round, then simulates Ctrl-C.
  function fetchOnceThenStop(responses: Record<number, any>) {
    let calls = 0
    consumer.fetch.callsFake(async ({node}: {node: number}) => {
      calls++
      if (calls > 2) process.emit('SIGINT')
      return calls <= 2 ? responses[node] : {responses: []}
    })
  }

  it('requires an app flag', async () => {
    const {error} = await runCommand(TopicsTail, ['my-topic'])
    expect(error?.message).toContain('Missing required flag app')
  })

  it('requires a topic argument', async () => {
    const {error} = await runCommand(TopicsTail, ['--app', 'myapp'])
    expect(error?.message).toContain('Missing 1 required arg')
  })

  it('prints new messages from every partition until Ctrl-C', async () => {
    stubApi(api)
    fetchOnceThenStop({
      // The batch starts before the requested offset 5; offset 4 must be skipped.
      1: fetchResponse(0, [{attributes: 0, firstOffset: 4n, records: [record(0, 'old'), record(1, 'hello'), record(2, null)]}]),
      // A transaction marker at offset 7, then a message longer than --max-length.
      2: fetchResponse(1, [
        {attributes: IS_CONTROL, firstOffset: 7n, records: [record(0, 'marker')]},
        {attributes: 0, firstOffset: 8n, records: [record(0, 'abcdefghij')]},
      ]),
    })

    const {error, stdout} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp', '--max-length', '5'])

    expect(error).toBeUndefined()
    expect(stdout).toBe('my-topic 0 5 5 hello\nmy-topic 0 6 0 NULL\nmy-topic 1 8 10 abcde\n')
    // One fetch per leader, starting at the end offsets.
    expect(consumer.fetch.firstCall.args[0]).toMatchObject({node: 1, topics: [{partitions: [{fetchOffset: 5n, partition: 0}], topicId: 'topic-id'}]})
    expect(consumer.fetch.secondCall.args[0]).toMatchObject({node: 2, topics: [{partitions: [{fetchOffset: 7n, partition: 1}]}]})
    // The next round continues after the last message read, and past the marker.
    expect(consumer.fetch.thirdCall.args[0].topics[0].partitions[0].fetchOffset).toBe(7n)
    expect(consumer.fetch.getCall(3).args[0].topics[0].partitions[0].fetchOffset).toBe(9n)
    expect(consumer.close.calledOnce).to.be.true
  })

  it('adds the multi-tenant prefix, and prints the topic as given', async () => {
    stubApi(api, 'tenant-1.')
    fetchOnceThenStop({1: fetchResponse(0, [{attributes: 0, firstOffset: 5n, records: [record(0, 'hi')]}]), 2: {responses: []}})

    const {stdout} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])

    expect(consumer.listOffsets.firstCall.args[0]).toStrictEqual({topics: ['tenant-1.my-topic']})
    expect(stdout).toBe('my-topic 0 5 2 hi\n')
  })

  it('skips to the end when messages were deleted before they were read', async () => {
    stubApi(api)
    let calls = 0
    consumer.fetch.callsFake(async () => {
      calls++
      if (calls === 1) throw new ProtocolError('OFFSET_OUT_OF_RANGE')
      if (calls > 2) process.emit('SIGINT')
      return {responses: []}
    })

    const {error} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])

    expect(error).toBeUndefined()
    expect(consumer.listOffsets.calledTwice).to.be.true
  })

  it('handles connection errors', async () => {
    consumer.metadata.rejects(new Error('connection failed'))
    stubApi(api)

    const {error} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])
    expect(error?.message).toContain('Could not connect to kafka')
  })

  it('handles subscribe errors', async () => {
    consumer.listOffsets.rejects(Object.assign(new Error('Listing offsets failed.'), {errors: [new Error('Unknown topic my-topic.')]}))
    stubApi(api)

    const {error} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])
    expect(error?.message).toContain('Could not subscribe to topic: Unknown topic my-topic.')
  })

  it('fails instead of retrying forever on other fetch errors', async () => {
    consumer.fetch.rejects(new Error('Topic authorization failed.'))
    stubApi(api)

    const {error} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])
    expect(error?.message).toContain('Could not read from topic: Topic authorization failed.')
    expect(consumer.close.calledOnce).to.be.true
  })
})
