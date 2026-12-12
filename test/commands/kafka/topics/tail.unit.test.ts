import {
  IS_CONTROL, IS_TRANSACTIONAL, MultipleErrors, NetworkError, ProtocolError, protocolErrors, ResponseError, TimeoutError, UserError,
} from '@platformatic/kafka'
import nock from 'nock'
import {setTimeout as delay} from 'node:timers/promises'
import sinon from 'sinon'
import {
  afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest'

import TopicsTail from '../../../../src/commands/kafka/topics/tail.js'
import {kafkaClient} from '../../../../src/lib/kafka.js'
import {runCommand} from '../../../helpers/run-command.js'

// Resolve retry delays immediately, and let tests assert the delay that was requested.
vi.mock('node:timers/promises', () => ({setTimeout: vi.fn(async () => {})}))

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
const fetchResponse = (partitionIndex: number, records: any[]) => ({
  errorCode: 0,
  responses: [{partitions: [{errorCode: 0, partitionIndex, records}], topicId: 'topic-id'}],
})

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
    vi.mocked(delay).mockClear()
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
      1: fetchResponse(0, [{
        attributes: 0, firstOffset: 4n, lastOffsetDelta: 2, records: [record(0, 'old'), record(1, 'hello'), record(2, null)],
      }]),
      // A transaction marker at offset 7, then a message longer than --max-length.
      2: fetchResponse(1, [
        {
          attributes: IS_CONTROL, firstOffset: 7n, lastOffsetDelta: 0, records: [record(0, 'marker')],
        },
        {
          attributes: 0, firstOffset: 8n, lastOffsetDelta: 0, records: [record(0, 'abcdefghij')],
        },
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
    fetchOnceThenStop({
      1: fetchResponse(0, [{
        attributes: 0, firstOffset: 5n, lastOffsetDelta: 0, records: [record(0, 'hi')],
      }]), 2: {responses: []},
    })

    const {stdout} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])

    expect(consumer.listOffsets.firstCall.args[0]).toStrictEqual({topics: ['tenant-1.my-topic']})
    expect(stdout).toBe('my-topic 0 5 2 hi\n')
  })

  it('advances past an empty aborted batch and prints the next committed message', async () => {
    stubApi(api)
    consumer.fetch.callsFake(async ({node, topics}: {node: number, topics: Array<{partitions: Array<{fetchOffset: bigint}>}>}) => {
      if (node === 2) return {responses: []}
      if (consumer.fetch.callCount === 1) {
        return fetchResponse(0, [{
          attributes: IS_TRANSACTIONAL, firstOffset: 5n, lastOffsetDelta: 2, records: [],
        }])
      }

      process.emit('SIGINT')
      return topics[0].partitions[0].fetchOffset === 8n
        ? fetchResponse(0, [{
          attributes: 0, firstOffset: 8n, lastOffsetDelta: 0, records: [record(0, 'committed')],
        }])
        : {responses: []}
    })

    const {error, stdout} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])

    expect(error).toBeUndefined()
    expect(stdout).toBe('my-topic 0 8 9 committed\n')
  })

  it('resets only the partition whose offset expired on a shared leader', async () => {
    stubApi(api)
    consumer.metadata.callsFake(async ({topics}: {topics: string[]}) => ({
      topics: new Map(topics.map(topic => [topic, {id: 'topic-id', partitions: [{leader: 1}, {leader: 1}]}])),
    }))
    consumer.listOffsets.onSecondCall().resolves(new Map([['my-topic', [12n]]]))
    const healthy = {
      attributes: 0, firstOffset: 7n, lastOffsetDelta: 0, records: [record(0, 'healthy')],
    }
    const response = fetchResponse(1, [healthy])
    response.responses[0].partitions.unshift({
      errorCode: protocolErrors.OFFSET_OUT_OF_RANGE.code, partitionIndex: 0, records: [],
    })
    consumer.fetch.onFirstCall().rejects(new ResponseError(1, 17, {
      '/responses/0/partitions/0': [protocolErrors.OFFSET_OUT_OF_RANGE.code, null],
    }, response))
    consumer.fetch.onSecondCall().callsFake(async () => {
      process.emit('SIGINT')
      return fetchResponse(1, [healthy])
    })

    const {error, stdout} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])

    expect(error).toBeUndefined()
    expect(stdout).toBe('my-topic 1 7 7 healthy\n')
    expect(consumer.listOffsets.secondCall.args[0]).toStrictEqual({partitions: {'my-topic': [0]}, topics: ['my-topic']})
    expect(consumer.fetch.secondCall.args[0].topics[0].partitions).toMatchObject([
      {fetchOffset: 12n, partition: 0},
      {fetchOffset: 7n, partition: 1},
    ])
  })

  it('refreshes topic metadata and keeps offsets when a partition changes leaders', async () => {
    stubApi(api)
    consumer.metadata.callsFake(async ({forceUpdate, topics}: {forceUpdate: boolean, topics: string[]}) => ({
      topics: new Map(topics.map(topic => [topic, {id: 'topic-id', partitions: [{leader: forceUpdate ? 3 : 1}, {leader: 2}]}])),
    }))
    consumer.fetch.callsFake(async ({node}: {node: number}) => {
      if (node === 2) return {responses: []}
      if (node === 3) {
        process.emit('SIGINT')
        return fetchResponse(0, [{
          attributes: 0, firstOffset: 6n, lastOffsetDelta: 0, records: [record(0, 'after')],
        }])
      }

      if (consumer.fetch.callCount === 1) {
        return fetchResponse(0, [{
          attributes: 0, firstOffset: 5n, lastOffsetDelta: 0, records: [record(0, 'before')],
        }])
      }

      throw new MultipleErrors('fetch failed 2 times', [
        new ProtocolError('NOT_LEADER_OR_FOLLOWER'),
        new ProtocolError('NOT_LEADER_OR_FOLLOWER'),
      ])
    })

    const {error, stdout} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])

    expect(error).toBeUndefined()
    expect(stdout).toBe('my-topic 0 5 6 before\nmy-topic 0 6 5 after\n')
    expect(consumer.metadata.lastCall.args[0]).toStrictEqual({forceUpdate: true, topics: ['my-topic']})
    expect(consumer.fetch.getCall(4).args[0]).toMatchObject({node: 3, topics: [{partitions: [{fetchOffset: 6n, partition: 0}]}]})
    expect(consumer.listOffsets.calledOnce).to.be.true
  })

  it.each([
    ['a network error', () => new MultipleErrors('fetch failed 4 times', [new NetworkError('connection reset')])],
    ['a timeout', () => new TimeoutError('request timed out')],
    ['a missing broker', () => new UserError('Cannot find broker with node id 1')],
  ])('refreshes metadata and keeps tailing after %s', async (_name, makeError) => {
    stubApi(api)
    consumer.metadata.callsFake(async ({forceUpdate, topics}: {forceUpdate: boolean, topics: string[]}) => ({
      topics: new Map(topics.map(topic => [topic, {id: 'topic-id', partitions: [{leader: forceUpdate ? 3 : 1}, {leader: 2}]}])),
    }))
    consumer.fetch.callsFake(async ({node}: {node: number}) => {
      if (node === 2) return {responses: []}
      if (node === 1) throw makeError()
      process.emit('SIGINT')
      return fetchResponse(0, [{
        attributes: 0, firstOffset: 5n, lastOffsetDelta: 0, records: [record(0, 'back')],
      }])
    })

    const {error, stdout} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])

    expect(error).toBeUndefined()
    expect(stdout).toBe('my-topic 0 5 4 back\n')
    expect(consumer.metadata.lastCall.args[0]).toStrictEqual({forceUpdate: true, topics: ['my-topic']})
  })

  it('gives up when the cluster stays unreachable', async () => {
    stubApi(api)
    consumer.fetch.rejects(new NetworkError('connection refused'))

    const {error} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])

    expect(error?.message).toContain('Could not read from topic: Lost connection to the Kafka cluster')
    expect(consumer.fetch.callCount).toBeLessThan(50)
    expect(consumer.close.calledOnce).to.be.true
  }, 20_000)

  it('does not fetch from a partition with no leader', async () => {
    stubApi(api)
    consumer.metadata.callsFake(async ({forceUpdate, topics}: {forceUpdate: boolean, topics: string[]}) => ({
      topics: new Map(topics.map(topic => [topic, {id: 'topic-id', partitions: [{leader: 1}, {leader: forceUpdate ? 2 : -1}]}])),
    }))
    consumer.fetch.callsFake(async ({node}: {node: number}) => {
      if (node === 2) process.emit('SIGINT')
      return {responses: []}
    })

    const {error} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])

    expect(error).toBeUndefined()
    expect(consumer.fetch.getCalls().map((call: any) => call.args[0].node)).not.toContain(-1)
    expect(consumer.fetch.lastCall.args[0]).toMatchObject({node: 2, topics: [{partitions: [{fetchOffset: 7n, partition: 1}]}]})
  })

  it('starts a partition added while tailing at its earliest offset', async () => {
    stubApi(api)
    let round = 0
    consumer.metadata.callsFake(async ({topics}: {topics: string[]}) => ({
      topics: new Map(topics.map(topic => [topic, {id: 'topic-id', partitions: [{leader: 1}, {leader: 2}, ...(round > 0 ? [{leader: 1}] : [])]}])),
    }))
    consumer.listOffsets.callsFake(async ({timestamp, topics}: {timestamp?: bigint, topics: string[]}) => (
      new Map([[topics[0], timestamp === -2n ? [undefined, undefined, 3n] : [5n, 7n]]])
    ))
    consumer.fetch.callsFake(async ({node}: {node: number}) => {
      round++
      if (round > 4) process.emit('SIGINT')
      return {responses: []}
    })

    const {error} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])

    expect(error).toBeUndefined()
    expect(consumer.listOffsets.secondCall.args[0]).toStrictEqual({partitions: {'my-topic': [2]}, timestamp: -2n, topics: ['my-topic']})
    const fetched = consumer.fetch.getCalls().flatMap((call: any) => call.args[0].topics[0].partitions)
    expect(fetched.find((p: any) => p.partition === 2)).toMatchObject({fetchOffset: 3n})
  })

  describe('when an offset is out of range', () => {
    function rejectOutOfRange(partitionIndex: number) {
      const response = {
        errorCode: 0,
        responses: [{partitions: [{errorCode: protocolErrors.OFFSET_OUT_OF_RANGE.code, partitionIndex, records: []}], topicId: 'topic-id'}],
      }
      return new ResponseError(1, 17, {
        [`/responses/0/partitions/${partitionIndex}`]: [protocolErrors.OFFSET_OUT_OF_RANGE.code, null],
      }, response)
    }

    const resetOffsets = (latest: bigint[], earliest: bigint[]) =>
      consumer.listOffsets.callsFake(async ({timestamp, topics}: {timestamp?: bigint, topics: string[]}) => (
        // The first call is the start-up lookup: partition 0 is at 5, partition 1 at 7.
        new Map([[topics[0], consumer.listOffsets.callCount === 1 ? [5n, 7n] : (timestamp === -2n ? earliest : latest)]])
      ))

    async function tailAfterOutOfRange(partitionIndex: number) {
      stubApi(api)
      let rejected = false
      consumer.fetch.callsFake(async ({node}: {node: number}) => {
        if (!rejected && node === 2) {
          rejected = true
          throw rejectOutOfRange(partitionIndex)
        }

        if (rejected) process.emit('SIGINT')
        return {responses: []}
      })
      const result = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])
      expect(result.error).toBeUndefined()
      const fetched = consumer.fetch.getCalls().flatMap((call: any) => call.args[0].topics[0].partitions)
      return fetched.findLast((p: any) => p.partition === partitionIndex).fetchOffset
    }

    it('resets to the earliest offset when it is below the log start', async () => {
      // Partition 1 was at 7, but retention moved the log start to 20.
      resetOffsets([5n, 90n], [0n, 20n])
      expect(await tailAfterOutOfRange(1)).toBe(20n)
    })

    it('resets to the latest offset when it is past the end of the log', async () => {
      // Partition 1 was at 7, but the log was truncated to end at 4.
      resetOffsets([5n, 4n], [0n, 0n])
      expect(await tailAfterOutOfRange(1)).toBe(4n)
    })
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
    // Stop the loop after a few calls, so a regression fails the assertions instead of hanging.
    consumer.fetch.callsFake(async () => {
      if (consumer.fetch.callCount > 5) process.emit('SIGINT')
      throw new Error('Topic authorization failed.')
    })
    stubApi(api)

    const {error} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])
    expect(error?.message).toContain('Could not read from topic: Topic authorization failed.')
    expect(consumer.fetch.callCount).toBeLessThanOrEqual(2)
    expect(consumer.close.calledOnce).to.be.true
  })

  it('stops fetching after Ctrl-C', async () => {
    stubApi(api)
    consumer.fetch.callsFake(async () => {
      // Fail instead of looping forever if SIGINT is ignored.
      if (consumer.fetch.callCount > 6) throw new Error('still fetching after SIGINT')
      process.emit('SIGINT')
      return {responses: []}
    })

    const {error} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])

    expect(error).toBeUndefined()
    expect(consumer.fetch.callCount).toBe(2)
    expect(consumer.close.calledOnce).to.be.true
  })

  it('waits before retrying so a leader outage is not a tight loop', async () => {
    stubApi(api)
    consumer.metadata.callsFake(async ({forceUpdate, topics}: {forceUpdate: boolean, topics: string[]}) => ({
      topics: new Map(topics.map(topic => [topic, {id: 'topic-id', partitions: [{leader: forceUpdate ? 1 : -1}, {leader: 2}]}])),
    }))
    consumer.fetch.callsFake(async ({node}: {node: number}) => {
      // Node 1 only leads partition 0 after the retry; stop once it is reached.
      if (node === 1) process.emit('SIGINT')
      return {responses: []}
    })

    const {error} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp'])

    expect(error).toBeUndefined()
    expect(delay).toHaveBeenCalledWith(250)
  })

  describe('--max-length truncation', () => {
    // '€' is 3 bytes and '😀' is 4 bytes in UTF-8.
    const tailValue = async (value: Buffer | string, maxLength: string) => {
      stubApi(api)
      fetchOnceThenStop({
        1: fetchResponse(0, [{
          attributes: 0, firstOffset: 5n, lastOffsetDelta: 0, records: [{offsetDelta: 0, value: Buffer.from(value)}],
        }]),
        2: {responses: []},
      })
      const {error, stdout} = await runCommand(TopicsTail, ['my-topic', '--app', 'myapp', '--max-length', maxLength])
      expect(error).toBeUndefined()
      return stdout.replace(/^my-topic 0 5 \d+ /, '').replace(/\n$/, '')
    }

    it.each([
      ['cuts ASCII at the limit', 'abcdefgh', '5', 'abcde'],
      ['backs up to the start of a split 3-byte character', '€€€', '4', '€'],
      ['backs up to the start of a split 4-byte character', '😀😀', '6', '😀'],
      ['keeps a character that ends exactly at the limit', '€€', '3', '€'],
      ['keeps the whole value when it fits exactly', '€€', '6', '€€'],
      ['backs up past a character straddling the limit', 'a€', '3', 'a'],
      ['keeps the first character when it is longer than the limit', '€€', '2', '€'],
      ['keeps the first 4-byte character when the limit is 1', '😀', '1', '😀'],
      ['falls back to the default for a negative limit', '€€', '-5', '€€'],
      ['falls back to the default for a limit of zero', 'abc', '0', 'abc'],
    ])('%s', async (_name, value, maxLength, expected) => {
      expect(await tailValue(value, maxLength)).toBe(expected)
    })

    it('never prints an empty value for a non-empty one, even with invalid UTF-8', async () => {
      // A run of continuation bytes with no lead byte: cut where it is instead of walking back to nothing.
      const output = await tailValue(Buffer.alloc(10, 0x80), '5')
      expect(output.length).toBeGreaterThan(0)
    })
  })
})
