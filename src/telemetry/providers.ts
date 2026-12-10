import type { Destinations } from './destinations'
import type { Analytics } from './events'
import type { Command, ErrorReporting } from './types'
import { Effect } from 'effect'
import { ignoreOptional, optional } from '../effects'

const timeout = 1000

export const createProviders = Effect.fn('telemetry.providers')(function* (settings: Destinations, installationId: string, command: Command) {
  const abort = yield* Effect.acquireRelease(
    Effect.sync(() => new AbortController()),
    abort => Effect.sync(() => abort.abort()),
  )
  const closing = new Set<Analytics | ErrorReporting>()
  const closeAdapter = (adapter: Analytics | ErrorReporting | undefined) => Effect.suspend(() => {
    if (!adapter || closing.has(adapter))
      return Effect.void
    closing.add(adapter)
    return Effect.suspend(() => adapter.close()).pipe(ignoreOptional)
  })
  // Each acquisition registers its own finalizer before another import can be
  // interrupted. Initialization itself does not perform network requests.
  const [analytics, errors] = yield* Effect.all([
    settings.posthogApiKey ? Effect.acquireRelease(
      Effect.tryPromise(() => import('./posthog')).pipe(
        Effect.flatMap(({ createAnalytics }) => Effect.try(() => createAnalytics({ apiKey: settings.posthogApiKey, host: settings.posthogHost }, installationId, abort.signal, timeout))),
      ),
      adapter => closeAdapter(adapter).pipe(Effect.interruptible, Effect.timeoutOption(timeout)),
    ).pipe(optional(undefined)) : Effect.succeed(undefined),
    settings.sentryDsn ? Effect.acquireRelease(
      Effect.tryPromise(() => import('./sentry')).pipe(
        Effect.flatMap(({ createErrorReporting }) => Effect.try(() => createErrorReporting(settings.sentryDsn, command, abort.signal, timeout))),
      ),
      adapter => closeAdapter(adapter).pipe(Effect.interruptible, Effect.timeoutOption(timeout)),
    ).pipe(optional(undefined)) : Effect.succeed(undefined),
  ], { concurrency: 'unbounded' })
  let closed = false
  const close = () => Effect.suspend(() => {
    if (closed)
      return Effect.void
    closed = true
    return Effect.all([closeAdapter(analytics), closeAdapter(errors)], { concurrency: 'unbounded' }).pipe(
      Effect.interruptible, Effect.timeoutOption(timeout), Effect.asVoid,
      Effect.ensuring(Effect.sync(() => abort.abort())),
    )
  })
  yield* Effect.addFinalizer(() => close())
  return { analytics, errors, close }
})
