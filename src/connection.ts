import { parseEnv } from 'node:util'
import { Context, Effect, Layer } from 'effect'
import type { CliError } from './errors'
import { OAuth } from './oauth/client'
import { Env } from './services'

export interface Connection {
  endpoint: string
  token: string
  auth: 'oauth' | 'token'
}

export const cliEndpoint = Effect.gen(function* () {
  const env = yield* Env
  return env.get('INALIA_ENDPOINT')?.trim() || 'https://api.inalia.app'
})

export const connect = Effect.fn('connection.connect')(function* (content: string, onUrl: (message: string) => Effect.Effect<void>) {
  const envService = yield* Env
  const oauth = yield* OAuth
  const env = parseEnv(content)
  const token = (envService.get('VITE_INALIA_API_KEY') ?? env.VITE_INALIA_API_KEY ?? '').replace(/\\\$/g, '$').trim()
  const endpoint = yield* cliEndpoint
  if (token)
    return { endpoint, token, auth: 'token' } satisfies Connection

  // Preserve browser recovery for expired, missing, or revoked sessions.
  const oauthToken = yield* oauth.accessToken(endpoint).pipe(Effect.catch(() =>
    oauth.login({ endpoint, onUrl }).pipe(Effect.andThen(() => oauth.accessToken(endpoint)))))
  return { endpoint, token: oauthToken, auth: 'oauth' } satisfies Connection
})

export function connectionEnv(connection: Connection, talkNumber: string): Record<string, string | undefined> {
  return {
    VITE_INALIA_AUTH: undefined,
    VITE_INALIA_TALK_NUMBER: talkNumber,
    VITE_INALIA_API_KEY: connection.auth === 'token' ? connection.token : undefined,
  }
}

export class Connections extends Context.Service<Connections, {
  cliEndpoint: Effect.Effect<string>
  connect: (content: string, onUrl: (message: string) => Effect.Effect<void>) => Effect.Effect<Connection, CliError>
}>()('inalia/Connections') {}

export const ConnectionsLive = Layer.effect(Connections, Effect.gen(function* () {
  const context = yield* Effect.context<Env | OAuth>()
  return {
    cliEndpoint: cliEndpoint.pipe(Effect.provideContext(context)),
    connect: (content, onUrl) => connect(content, onUrl).pipe(Effect.provideContext(context)),
  }
}))
