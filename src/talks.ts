import type { Connection } from './connection'
import { Context, Effect, Layer, Schema } from 'effect'
import { CliError } from './errors'
import { Http } from './services'

export const Talk = Schema.Struct({
  number: Schema.Union([Schema.String, Schema.Number]),
  title: Schema.String,
  scheduled_at: Schema.optionalKey(Schema.String),
})
export type Talk = typeof Talk.Type
const Account = Schema.Struct({ data: Schema.Struct({ username: Schema.String.check(Schema.isPattern(/\S/)) }) })
const TalksResponse = Schema.Struct({ data: Schema.Array(Talk) })

function accountUrl(endpoint: string, path: string) {
  return Effect.try({
    try: () => {
      const url = new URL(`${endpoint.replace(/\/$/, '')}/api/${path}`)
      if (!['http:', 'https:'].includes(url.protocol))
        throw new Error('Invalid protocol')
      return url.href
    },
    catch: () => new CliError('Inalia endpoint must be an HTTP(S) server origin.', 'configuration'),
  })
}

const request = Effect.fn('talks.request')(function* (url: string, token: string, message: string) {
  const http = yield* Http
  const response = yield* http.request(url, { headers: { Authorization: `Bearer ${token.trim()}` } }).pipe(
    Effect.mapError(() => new CliError(message, 'connection')),
  )
  if (!response.ok)
    return yield* Effect.fail(new CliError(message, 'connection'))
  return response.data
})

export const fetchUsername = Effect.fn('talks.fetchUsername')(function* (endpoint: string, apiKey: string, auth: Connection['auth'] = 'token') {
  const url = yield* accountUrl(endpoint, `${auth === 'oauth' ? 'slidev/' : ''}me`)
  const response = yield* request(url, apiKey, 'Could not discover the Inalia account. Check your connection and account access.')
  const account = yield* Schema.decodeUnknownEffect(Account)(response).pipe(
    Effect.mapError(() => new CliError('Inalia account discovery failed: username is missing.', 'connection')),
  )
  return account.data.username
})

export const listTalks = Effect.fn('talks.listTalks')(function* (endpoint: string, username: string, apiKey: string, auth: Connection['auth'] = 'token') {
  const url = yield* accountUrl(endpoint, `${auth === 'oauth' ? 'slidev/' : ''}${encodeURIComponent(username.trim())}/talks`)
  const response = yield* request(url, apiKey, 'Could not list talks. Check your connection, permissions, and account access.')
  const talks = yield* Schema.decodeUnknownEffect(TalksResponse)(response).pipe(
    Effect.mapError(() => new CliError('Unexpected talk list response. Check your Inalia server version.', 'connection')),
  )
  return talks.data
})

export class Talks extends Context.Service<Talks, {
  fetchUsername: (endpoint: string, apiKey: string, auth?: Connection['auth']) => Effect.Effect<string, CliError>
  listTalks: (endpoint: string, username: string, apiKey: string, auth?: Connection['auth']) => Effect.Effect<readonly Talk[], CliError>
}>()('inalia/Talks') {}

export const TalksLive = Layer.effect(Talks, Effect.gen(function* () {
  const context = yield* Effect.context<Http>()
  return {
    fetchUsername: (endpoint, apiKey, auth) => fetchUsername(endpoint, apiKey, auth).pipe(Effect.provideContext(context)),
    listTalks: (endpoint, username, apiKey, auth) => listTalks(endpoint, username, apiKey, auth).pipe(Effect.provideContext(context)),
  }
}))
