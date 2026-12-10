import type { Analytics } from './events'
import { Effect } from 'effect'
import { PostHog } from 'posthog-node'
import { sanitizeProperties } from './events'

export function createAnalytics(settings: { apiKey: string, host: string }, installationId: string, signal: AbortSignal, timeout: number): Analytics {
  let distinctId = installationId
  const client = new PostHog(settings.apiKey, {
    host: settings.host,
    persistence: 'memory',
    flushAt: 20,
    flushInterval: 0,
    maxQueueSize: 50,
    fetchRetryCount: 0,
    captureMaxRetries: 0,
    requestTimeout: timeout,
    disableGeoip: true,
    enableExceptionAutocapture: false,
    enableLocalEvaluation: false,
    captureTracingHeaders: false,
    fetch: (url, options) => fetch(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.any([signal, options.signal || AbortSignal.timeout(timeout)]),
    }),
    beforeSend(event) {
      if (event.distinctId !== installationId && event.distinctId !== distinctId)
        return null
      const properties = sanitizeProperties(event.event, event.properties || {})
      return properties ? {
        event: event.event,
        distinctId: event.distinctId,
        timestamp: event.timestamp,
        uuid: event.uuid,
        options: { process_person_profile: false },
        properties: { ...properties, $geoip_disable: true, $process_person_profile: false },
      } : null
    },
  })
  client.on('error', () => {})
  return {
    identify: userId => Effect.sync(() => {
      if (Number.isSafeInteger(userId) && userId > 0)
        distinctId = `user:${userId}`
    }),
    capture: (event, properties) => Effect.sync(() => {
      try {
        client.capture({ distinctId, event, properties, options: { process_person_profile: false } })
      }
      catch {}
    }),
    close: () => Effect.tryPromise(() => client.shutdown(timeout)).pipe(Effect.ignore),
  }
}
