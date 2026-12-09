// Wrapper around @platformatic/kafka to make it easier to mock in tests.
//
// @platformatic/kafka negotiates API versions with each broker (ApiVersions), so it
// works on Kafka 3.x and on Kafka 4.x, which removed the old request versions that
// @heroku/no-kafka hard-coded (KIP-896).
import {
  Consumer, type ConsumerOptions, Producer, type ProducerOptions, stringSerializers,
} from '@platformatic/kafka'

import {ClusterConfig} from './shared.js'

// Heroku Kafka broker URLs look like `kafka+ssl://host:9096,kafka+ssl://host2:9096`.
export function brokerList(url: string | undefined): string[] {
  return (url ?? '').split(',').map(u => u.trim().replace(/^kafka(\+ssl)?:\/\//, '')).filter(Boolean)
}

// Heroku Kafka broker certificates are not issued for the broker hostnames, so
// only the chain is verified, against the cluster's own trusted CA.
const skipHostnameCheck = (): Error | undefined => undefined

function connectionOptions(config: ClusterConfig, clientId: string) {
  return {
    bootstrapBrokers: brokerList(config.url),
    clientId,
    tls: {
      ca: config.trustedCert,
      cert: config.clientCert,
      checkServerIdentity: skipHostnameCheck,
      key: config.clientCertKey,
    },
  }
}

export class KafkaClient {
  createConsumer(config: ClusterConfig, clientId: string): Consumer {
    const options: ConsumerOptions<Buffer, Buffer, Buffer, Buffer> = {
      ...connectionOptions(config, clientId),
      // Required by the client, but tail never joins it: it only uses metadata,
      // listOffsets and fetch, so no consumer group is created and none is needed on
      // multi-tenant plans.
      groupId: `${config.prefix ?? ''}${clientId}`,
    }
    return new Consumer(options)
  }

  createProducer(config: ClusterConfig, clientId: string): Producer<string, string, string, string> {
    const options: ProducerOptions<string, string, string, string> = {
      ...connectionOptions(config, clientId),
      serializers: stringSerializers,
    }
    return new Producer(options)
  }
}

// Export a singleton instance
export const kafkaClient = new KafkaClient()

// @platformatic/kafka wraps broker errors in MultipleErrors (`errors: [...]`); report
// the innermost cause, e.g. "This server does not host this topic-partition."
export function errorMessage(error: unknown): string {
  const {errors, message} = (error ?? {}) as {errors?: unknown[], message?: string}
  if (errors?.length) return errorMessage(errors[0])
  return message ?? String(error)
}
