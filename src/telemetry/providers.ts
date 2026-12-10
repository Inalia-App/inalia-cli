import type { Destinations } from './destinations'
import type { Command, EventName, EventProperties, Stage } from './events'
import { createTransport, defaultStackParser, NodeClient } from '@sentry/node'
import { PostHog } from 'posthog-node'
import packageJSON from '../../package.json' with { type: 'json' }
import { sanitizeProperties } from './events'
import { sanitizeSentryEvent } from './sentry'

const timeout = 1000

export async function createProviders(settings: Destinations, installationId: string, command: Command) {
  const abort = new AbortController()
  let posthog: PostHog | undefined
  let sentry: NodeClient | undefined
  let stage: Stage = 'command'
  if (settings.posthogApiKey) {
    try {
      posthog = new PostHog(settings.posthogApiKey, {
        host: settings.posthogHost,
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
          signal: AbortSignal.any([abort.signal, options.signal || AbortSignal.timeout(timeout)]),
        }),
        beforeSend(event) {
          if (event.distinctId !== installationId)
            return null
          const properties = sanitizeProperties(event.event, event.properties || {})
          return properties ? {
            event: event.event,
            distinctId: installationId,
            timestamp: event.timestamp,
            uuid: event.uuid,
            options: { process_person_profile: false },
            properties: { ...properties, $geoip_disable: true, $process_person_profile: false },
          } : null
        },
      })
      posthog.on('error', () => {})
    }
    catch {}
  }
  if (settings.sentryDsn) {
    try {
      sentry = new NodeClient({
        dsn: settings.sentryDsn,
        release: `inalia@${packageJSON.version}`,
        environment: 'production',
        integrations: [],
        stackParser: defaultStackParser,
        dataCollection: {
          userInfo: false,
          cookies: false,
          httpHeaders: false,
          httpBodies: [],
          urlQueryParams: false,
          genAI: { inputs: false, outputs: false },
          mcp: { inputs: false, outputs: false },
          graphQL: { document: false, variables: false },
          databaseQueryData: false,
          queues: false,
          stackFrameVariables: false,
          frameContextLines: 0,
        },
        includeServerName: false,
        includeLocalVariables: false,
        beforeSendLog: () => null,
        maxBreadcrumbs: 0,
        tracePropagationTargets: [],
        sendClientReports: false,
        enableOpenTelemetrySetup: false,
        enableRuntimeChannelInjection: false,
        tracesSampleRate: 0,
        transport: options => createTransport(options, async (request) => {
          const response = await fetch(options.url, {
            method: 'POST',
            headers: options.headers,
            body: typeof request.body === 'string' ? request.body : new Uint8Array(request.body).buffer,
            redirect: 'error',
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(timeout)]),
          })
          await response.body?.cancel()
          return {
            statusCode: response.status,
            headers: {
              'retry-after': response.headers.get('retry-after'),
              'x-sentry-rate-limits': response.headers.get('x-sentry-rate-limits'),
            },
          }
        }),
        beforeSend: event => sanitizeSentryEvent(event, command, stage),
      })
      sentry.init()
    }
    catch {}
  }
  return {
    capture(event: EventName, properties: EventProperties) {
      try {
        posthog?.capture({ distinctId: installationId, event, properties, options: { process_person_profile: false } })
      }
      catch {}
    },
    report(error: unknown, currentStage: Stage) {
      stage = currentStage
      try {
        sentry?.captureException(error)
      }
      catch {}
    },
    async close() {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.allSettled([
            Promise.resolve().then(() => posthog?.shutdown(timeout)),
            Promise.resolve().then(() => sentry?.close(timeout)),
          ]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeout)
          }),
        ])
      }
      finally {
        clearTimeout(timer)
        abort.abort()
      }
    },
  }
}
