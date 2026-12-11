import type { Connection } from '../connection'
import { Clock, Context, Effect, Layer, Schema } from 'effect'
import { cliEndpoint } from '../connection'
import { optional } from '../effects'
import { OAuthStore } from '../oauth/store'
import { Env, Http } from '../services'

const Account = Schema.Struct({ data: Schema.Struct({ id: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)) }) })

export const resolveAnalyticsUserId = Effect.fn('telemetry.identity')(function* (connection?: Connection) {
  return yield* Effect.gen(function* () {
    const endpoint = connection?.endpoint ?? (yield* cliEndpoint)
    // Never link self-hosted IDs or refresh credentials for telemetry.
    if (new URL(endpoint).origin !== 'https://api.inalia.app')
      return undefined
    const store = yield* OAuthStore
    const credentials = connection ? undefined : yield* store.read(endpoint)
    if (!connection && (!credentials || credentials.expires_at <= (yield* Clock.currentTimeMillis)))
      return undefined
    const token = connection?.token ?? credentials!.access_token
    const auth = connection?.auth ?? 'oauth'
    const http = yield* Http
    const response = yield* http.request(`https://api.inalia.app/api/${auth === 'oauth' ? 'slidev/' : ''}me`, {
      headers: { Authorization: `Bearer ${token.trim()}` }, timeout: 1000,
    })
    if (!response.ok)
      return undefined
    const account = yield* Schema.decodeUnknownEffect(Account)(response.data)
    return Number.isSafeInteger(account.data.id) ? account.data.id : undefined
  }).pipe(optional(undefined))
})

export class TelemetryIdentity extends Context.Service<TelemetryIdentity, {
  resolveUserId: (connection?: Connection) => Effect.Effect<number | undefined>
}>()('inalia/TelemetryIdentity') {}

export const TelemetryIdentityLive = Layer.effect(TelemetryIdentity, Effect.gen(function* () {
  const context = yield* Effect.context<Env | Http | OAuthStore>()
  return {
    resolveUserId: connection => resolveAnalyticsUserId(connection).pipe(Effect.provideContext(context)),
  }
}))
