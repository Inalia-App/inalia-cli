import process from 'node:process'
import { parseEnv } from 'node:util'
import { Effect } from 'effect'
import { accessToken, login } from './oauth/client'

export interface Connection {
  endpoint: string
  token: string
  auth: 'oauth' | 'token'
}

export function cliEndpoint(): string {
  return process.env.INALIA_ENDPOINT?.trim() || 'https://api.inalia.app'
}

export const connect = Effect.fn('connection.connect')(function* (content: string, onUrl: (message: string) => Effect.Effect<void>) {
  const env = parseEnv(content)
  const token = (process.env.VITE_INALIA_API_KEY ?? env.VITE_INALIA_API_KEY ?? '').replace(/\\\$/g, '$').trim()
  const endpoint = cliEndpoint()
  if (token)
    return { endpoint, token, auth: 'token' } satisfies Connection

  // Preserve browser recovery for expired, missing, or revoked sessions.
  const oauthToken = yield* accessToken(endpoint).pipe(Effect.catch(() =>
    login({ endpoint, onUrl }).pipe(Effect.andThen(() => accessToken(endpoint)))))
  return { endpoint, token: oauthToken, auth: 'oauth' } satisfies Connection
})

export function connectionEnv(connection: Connection, talkNumber: string): Record<string, string | undefined> {
  return {
    VITE_INALIA_AUTH: undefined,
    VITE_INALIA_TALK_NUMBER: talkNumber,
    VITE_INALIA_API_KEY: connection.auth === 'token' ? connection.token : undefined,
  }
}
