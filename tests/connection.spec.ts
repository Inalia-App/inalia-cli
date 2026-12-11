import { Effect, Layer } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cliEndpoint, connect as connectEffect, connectionEnv } from '../src/connection'
import { CliError } from '../src/errors'
import { OAuth } from '../src/oauth/client'
import { envLayer, run } from './effect'

const oauth = {
  login: vi.fn<typeof OAuth.Service.login>(),
  accessToken: vi.fn<typeof OAuth.Service.accessToken>(),
  logout: vi.fn<typeof OAuth.Service.logout>(),
}

let env: Record<string, string | undefined> = {}
const connect = (content: string, onUrl: (message: string) => Effect.Effect<void> = () => Effect.void) =>
  run(connectEffect(content, onUrl).pipe(Effect.provide(Layer.mergeAll(envLayer(env), Layer.succeed(OAuth, oauth)))))

beforeEach(() => {
  vi.resetAllMocks()
  env = {}
  oauth.login.mockReturnValue(Effect.void)
})

describe('CLI connection', () => {
  it('uses only the CLI endpoint override', async () => {
    expect(await run(cliEndpoint.pipe(Effect.provide(envLayer({ VITE_INALIA_ENDPOINT: 'https://ignored.example' }))))).toBe('https://api.inalia.app')
    expect(await run(cliEndpoint.pipe(Effect.provide(envLayer({ INALIA_ENDPOINT: 'http://localhost:8000' }))))).toBe('http://localhost:8000')
  })

  it('reuses OAuth without opening the browser', async () => {
    oauth.accessToken.mockReturnValue(Effect.succeed('oauth-secret'))
    expect(await connect('VITE_INALIA_ENDPOINT=https://ignored.example')).toEqual({
      endpoint: 'https://api.inalia.app',
      token: 'oauth-secret',
      auth: 'oauth',
    })
    expect(oauth.login).not.toHaveBeenCalled()
  })

  it('signs in when the session is unavailable and reads the new credentials', async () => {
    const onUrl = vi.fn(() => Effect.void)
    oauth.accessToken.mockReturnValueOnce(Effect.fail(new CliError('No session', 'authentication'))).mockReturnValueOnce(Effect.succeed('new-secret'))
    expect((await connect('', onUrl)).auth).toBe('oauth')
    expect(oauth.login).toHaveBeenCalledWith({ endpoint: 'https://api.inalia.app', onUrl })
    expect(oauth.accessToken).toHaveBeenCalledTimes(2)
  })

  it('propagates cancelled or failed login without retrying', async () => {
    oauth.accessToken.mockReturnValue(Effect.fail(new CliError('No session', 'authentication')))
    oauth.login.mockReturnValue(Effect.fail(new CliError('Cancelled', 'authentication')))
    await expect(connect('')).rejects.toThrow('Cancelled')
    expect(oauth.accessToken).toHaveBeenCalledTimes(1)
  })

  it('prefers an existing token over OAuth, with shell precedence over .env', async () => {
    env = { VITE_INALIA_API_KEY: ' shell-secret ' }
    const connection = await connect('VITE_INALIA_API_KEY=deck-secret')
    expect(connection).toEqual({ endpoint: 'https://api.inalia.app', token: 'shell-secret', auth: 'token' })
    expect(oauth.accessToken).not.toHaveBeenCalled()
    expect(oauth.login).not.toHaveBeenCalled()
  })

  it('uses a deck token even if the deck previously selected OAuth', async () => {
    expect((await connect('VITE_INALIA_AUTH=oauth\nVITE_INALIA_API_KEY="deck\\$secret"')).token).toBe('deck$secret')
    expect(oauth.login).not.toHaveBeenCalled()
  })

  it('persists an explicitly configured API key without an authentication mode', () => {
    expect(connectionEnv({ endpoint: 'https://dev.example', token: 'api-secret', auth: 'token' }, '2')).toEqual({
      VITE_INALIA_AUTH: undefined,
      VITE_INALIA_TALK_NUMBER: '2',
      VITE_INALIA_API_KEY: 'api-secret',
    })
  })

  it('does not persist OAuth credentials or endpoint settings', () => {
    expect(connectionEnv({ endpoint: 'https://dev.example', token: 'oauth-secret', auth: 'oauth' }, '2')).toEqual({
      VITE_INALIA_AUTH: undefined,
      VITE_INALIA_TALK_NUMBER: '2',
      VITE_INALIA_API_KEY: undefined,
    })
  })
})
