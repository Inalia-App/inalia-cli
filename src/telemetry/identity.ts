import type { Connection } from '../connection'
import { Clock, Effect, Schema } from 'effect'
import { optional } from '../effects'
import { cliEndpoint } from '../connection'
import { readCredentials } from '../oauth/store'
import { Http } from '../services'

const Account = Schema.Struct({ data: Schema.Struct({ id: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)) }) })

export const resolveAnalyticsUserId = Effect.fn('telemetry.identity')(function* (connection?: Connection) {
  return yield* Effect.gen(function* () {
    const endpoint = connection?.endpoint ?? cliEndpoint()
    // Never link self-hosted IDs or refresh credentials for telemetry.
    if (new URL(endpoint).origin !== 'https://api.inalia.app')
      return undefined
    const credentials = connection ? undefined : yield* readCredentials(endpoint)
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
