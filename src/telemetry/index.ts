import type { Scope } from 'effect'
import type { Connection } from '../connection'
import type { EventProperties } from './events'
import type { Command, Outcome, Stage } from './types'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { Context, Effect, Layer } from 'effect'
import packageJSON from '../../package.json' with { type: 'json' }
import { ignoreOptional, optional } from '../effects'
import { errorCategory } from '../errors'
import { TelemetryDestinations } from './destinations'
import { TelemetryIdentity } from './identity'
import { TelemetryPreferences } from './preferences'
import { TelemetryProviders } from './providers'
import { RequestTracing } from './tracing'

export interface Telemetry {
  identify: (connection?: Connection) => Effect.Effect<void>
  stage: (value: Stage) => Effect.Effect<void>
  finish: (outcome: Outcome, error?: unknown) => Effect.Effect<void>
}

const disabled: Telemetry = { identify: () => Effect.void, stage: () => Effect.void, finish: () => Effect.void }

export const startTelemetry = Effect.fn('telemetry.start')(function* (command: Command) {
  return yield* Effect.gen(function* () {
    const settings = yield* TelemetryDestinations
    if (!settings.posthogApiKey && !settings.sentryDsn)
      return disabled
    const preferences = yield* TelemetryPreferences
    const preference = yield* preferences.consent()
    if (!preference.enabled || !preference.installationId)
      return disabled
    const providersService = yield* TelemetryProviders
    const identity = yield* TelemetryIdentity
    const providers = yield* providersService.create(settings, `cli:${preference.installationId}`, command)
    const tracing = yield* RequestTracing
    const unregister = providers.errors?.traceRequest ? tracing.register(providers.errors.traceRequest) : () => {}
    yield* Effect.addFinalizer(() => Effect.sync(unregister))
    const started = performance.now()
    const common: EventProperties = {
      source: 'cli', cli_version: packageJSON.version, node_version: process.versions.node,
      platform: process.platform, arch: process.arch, command, invocation_id: randomUUID(),
    }
    let stage: Stage = 'command'
    let finished = false
    yield* Effect.suspend(() => providers.analytics?.capture('cli_command_started', common) ?? Effect.void).pipe(ignoreOptional)
    const telemetry: Telemetry = {
      identify: connection => Effect.gen(function* () {
        if (!providers.analytics || finished)
          return
        const userId = yield* identity.resolveUserId(connection)
        if (userId !== undefined && !finished)
          yield* providers.analytics.identify(userId)
      }).pipe(ignoreOptional),
      stage: value => Effect.sync(() => { stage = value }),
      finish: (outcome, error) => Effect.suspend(() => {
        if (finished)
          return Effect.void
        finished = true
        unregister()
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

export class TelemetryService extends Context.Service<TelemetryService, {
  start: (command: Command) => Effect.Effect<Telemetry, never, Scope.Scope>
}>()('inalia/TelemetryService') {}

export const TelemetryServiceLive = Layer.effect(TelemetryService, Effect.gen(function* () {
  const context = yield* Effect.context<TelemetryDestinations | TelemetryPreferences | TelemetryProviders | TelemetryIdentity | RequestTracing>()
  return {
    start: command => startTelemetry(command).pipe(Effect.provideContext(context)),
  }
}))
