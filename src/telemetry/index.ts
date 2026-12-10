import type { Files, Http } from '../services'
import type { Connection } from '../connection'
import type { EventProperties } from './events'
import type { Command, Outcome, Stage } from './types'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { Effect } from 'effect'
import packageJSON from '../../package.json' with { type: 'json' }
import { ignoreOptional, optional } from '../effects'
import { errorCategory } from '../errors'
import { destinations } from './destinations'
import { resolveAnalyticsUserId } from './identity'
import { consent } from './preferences'

export interface Telemetry {
  identify: (connection?: Connection) => Effect.Effect<void>
  stage: (value: Stage) => Effect.Effect<void>
  finish: (outcome: Outcome, error?: unknown) => Effect.Effect<void>
}

const disabled: Telemetry = { identify: () => Effect.void, stage: () => Effect.void, finish: () => Effect.void }

export const startTelemetry = Effect.fn('telemetry.start')(function* (command: Command) {
  return yield* Effect.gen(function* () {
    const settings = destinations()
    if (!settings.posthogApiKey && !settings.sentryDsn)
      return disabled
    const preference = yield* consent()
    if (!preference.enabled || !preference.installationId)
      return disabled
    const { createProviders } = yield* Effect.tryPromise(() => import('./providers'))
    const providers = yield* createProviders(settings, `cli:${preference.installationId}`, command)
    const started = performance.now()
    const common: EventProperties = {
      source: 'cli', cli_version: packageJSON.version, node_version: process.versions.node,
      platform: process.platform, arch: process.arch, command, invocation_id: randomUUID(),
    }
    const context = yield* Effect.context<Files | Http>()
    let stage: Stage = 'command'
    let finished = false
    yield* Effect.suspend(() => providers.analytics?.capture('cli_command_started', common) ?? Effect.void).pipe(ignoreOptional)
    const telemetry: Telemetry = {
      identify: connection => Effect.gen(function* () {
        if (!providers.analytics || finished)
          return
        const userId = yield* resolveAnalyticsUserId(connection).pipe(Effect.provideContext(context))
        if (userId !== undefined && !finished)
          yield* providers.analytics.identify(userId)
      }).pipe(ignoreOptional),
      stage: value => Effect.sync(() => { stage = value }),
      finish: (outcome, error) => Effect.suspend(() => {
        if (finished)
          return Effect.void
        finished = true
        const category = error === undefined ? undefined : errorCategory(error)
        return Effect.gen(function* () {
          yield* Effect.suspend(() => providers.analytics?.capture('cli_command_finished', {
            ...common, outcome, duration_ms: Math.round(performance.now() - started), stage,
            ...(category ? { error_category: category } : outcome === 'partial' ? { error_category: 'dependency' } : {}),
          }) ?? Effect.void).pipe(ignoreOptional)
          if (category === 'unexpected')
            yield* Effect.suspend(() => providers.errors?.report(error, stage) ?? Effect.void).pipe(ignoreOptional)
        }).pipe(Effect.ensuring(providers.close().pipe(ignoreOptional)), ignoreOptional)
      }),
    }
    yield* Effect.addFinalizer(() => telemetry.finish('cancelled'))
    return telemetry
  }).pipe(optional(disabled))
})
