import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Context, Effect, Layer, Schema } from 'effect'
import { optional } from '../effects'
import { CliError, hasCode } from '../errors'
import { atomicWrite, Env, Files, Terminal } from '../services'

export interface Preference {
  enabled: boolean
  installationId?: string
}

const PreferenceSchema = Schema.Union([
  Schema.Struct({ enabled: Schema.Literal(true), installationId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)) }),
  Schema.Struct({ enabled: Schema.Literal(false) }),
])
const Config = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

export const configPath = Effect.gen(function* () {
  const env = yield* Env
  return join(env.get('XDG_CONFIG_HOME') || join(homedir(), '.config'), 'inalia', 'config.json')
})

const readConfig = Effect.fn('preferences.readConfig')(function* () {
  const files = yield* Files
  const path = yield* configPath
  const content = yield* files.read(path).pipe(Effect.catch(error =>
    hasCode(error, 'ENOENT') ? Effect.succeed('{}') : Effect.fail(error)))
  return yield* Schema.decodeUnknownEffect(Config)(content).pipe(Effect.mapError(() =>
    new CliError('Invalid Inalia configuration.', 'configuration')))
})

const preference = (config: Record<string, unknown>): Effect.Effect<Preference | undefined, CliError> => Object.hasOwn(config, 'telemetry')
  ? Schema.decodeUnknownEffect(PreferenceSchema)(config.telemetry).pipe(Effect.mapError(() => new CliError('Invalid Inalia telemetry preference.', 'configuration')))
  : Effect.succeed(undefined)

export const readPreference = () => readConfig().pipe(Effect.flatMap(preference))

export const savePreference = Effect.fn('preferences.save')(function* (enabled: boolean | undefined) {
  const config: Record<string, unknown> = { ...yield* readConfig() }
  let value: Preference | undefined
  if (enabled === undefined) {
    delete config.telemetry
  }
  else {
    const previous = yield* preference(config).pipe(Effect.catch(() => Effect.succeed(undefined)))
    value = enabled ? { enabled: true, installationId: previous?.installationId || randomUUID() } : { enabled: false }
    config.telemetry = value
  }
  yield* atomicWrite(yield* configPath, `${JSON.stringify(config, null, 2)}\n`)
  return value
})

export const environmentOverride = Effect.gen(function* () {
  const env = yield* Env
  if (env.get('DO_NOT_TRACK') === '1')
    return false
  const value = env.get('INALIA_TELEMETRY')
  if (value !== undefined)
    return value === '1'
  return undefined
})

export const consent = Effect.fn('preferences.consent')(function* (interactive?: boolean) {
  const env = yield* Env
  const isInteractive = interactive ?? (env.isTTY() && !env.get('CI'))
  const override = yield* environmentOverride
  if (override === false)
    return { enabled: false } satisfies Preference
  return yield* Effect.gen(function* () {
    const stored = yield* readPreference()
    if (override === true)
      return { enabled: true, installationId: stored?.installationId || randomUUID() }
    if (stored)
      return stored
    if (!isInteractive)
      return { enabled: false }
    const terminal = yield* Terminal
    const choice = yield* terminal.confirm({
      message: 'Help improve Inalia by sharing CLI and Slidev addon usage statistics and unexpected error reports? Authenticated usage is linked to your Inalia account.', initialValue: false,
    })
    if (typeof choice === 'symbol')
      return { enabled: false }
    return (yield* savePreference(choice)) || { enabled: false }
  }).pipe(optional({ enabled: false } as Preference))
})

export class TelemetryPreferences extends Context.Service<TelemetryPreferences, {
  configPath: Effect.Effect<string>
  environmentOverride: Effect.Effect<boolean | undefined>
  read: () => Effect.Effect<Preference | undefined, CliError>
  save: (enabled: boolean | undefined) => Effect.Effect<Preference | undefined, CliError>
  consent: (interactive?: boolean) => Effect.Effect<Preference>
}>()('inalia/TelemetryPreferences') {}

export const TelemetryPreferencesLive = Layer.effect(TelemetryPreferences, Effect.gen(function* () {
  const context = yield* Effect.context<Env | Files | Terminal>()
  return {
    configPath: configPath.pipe(Effect.provideContext(context)),
    environmentOverride: environmentOverride.pipe(Effect.provideContext(context)),
    read: () => readPreference().pipe(Effect.provideContext(context)),
    save: enabled => savePreference(enabled).pipe(Effect.provideContext(context)),
    consent: interactive => consent(interactive).pipe(Effect.provideContext(context)),
  }
}))
