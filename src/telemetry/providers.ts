import type { Destinations } from './destinations'
import type { Analytics } from './events'
import type { Command, ErrorReporting } from './types'

const timeout = 1000

export async function createProviders(settings: Destinations, installationId: string, command: Command) {
  const abort = new AbortController()
  let analytics: Analytics | undefined
  let errors: ErrorReporting | undefined
  await Promise.all([
    (async () => {
      if (!settings.posthogApiKey)
        return
      try {
        const { createAnalytics } = await import('./posthog')
        analytics = createAnalytics({ apiKey: settings.posthogApiKey, host: settings.posthogHost }, installationId, abort.signal, timeout)
      }
      catch {}
    })(),
    (async () => {
      if (!settings.sentryDsn)
        return
      try {
        const { createErrorReporting } = await import('./sentry')
        errors = createErrorReporting(settings.sentryDsn, command, abort.signal, timeout)
      }
      catch {}
    })(),
  ])
  return {
    analytics,
    errors,
    async close() {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.allSettled([
            Promise.resolve().then(() => analytics?.close()),
            Promise.resolve().then(() => errors?.close()),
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
