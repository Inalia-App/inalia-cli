import { Effect } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cliEndpoint, connect as connectEffect, connectionEnv } from '../src/connection'
import { CliError } from '../src/errors'
import { accessToken, login } from '../src/oauth/client'
import { promise } from './effect'

const connect = promise(connectEffect)

vi.mock('../src/oauth/client', () => ({ accessToken: vi.fn(), login: vi.fn() }))

beforeEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  vi.stubEnv('INALIA_ENDPOINT', '')
  vi.stubEnv('VITE_INALIA_API_KEY', undefined)
  vi.mocked(login).mockReturnValue(Effect.succeed(undefined))
})

describe('CLI connection', () => {
  it('uses only the CLI endpoint override', () => {
    vi.stubEnv('VITE_INALIA_ENDPOINT', 'https://ignored.example')
    expect(cliEndpoint()).toBe('https://api.inalia.app')
    vi.stubEnv('INALIA_ENDPOINT', 'http://localhost:8000')
    expect(cliEndpoint()).toBe('http://localhost:8000')
  })

  it('reuses OAuth without opening the browser', async () => {
    vi.mocked(accessToken).mockReturnValue(Effect.succeed('oauth-secret'))
    expect(await connect('VITE_INALIA_ENDPOINT=https://ignored.example', vi.fn())).toEqual({
      endpoint: 'https://api.inalia.app',
      token: 'oauth-secret',
      auth: 'oauth',
    })
    expect(login).not.toHaveBeenCalled()
  })

  it('signs in when the session is unavailable and reads the new credentials', async () => {
    const onUrl = vi.fn()
    vi.mocked(accessToken).mockReturnValueOnce(Effect.fail(new CliError('No session', 'authentication'))).mockReturnValueOnce(Effect.succeed('new-secret'))
    expect((await connect('', onUrl)).auth).toBe('oauth')
    expect(login).toHaveBeenCalledWith({ endpoint: 'https://api.inalia.app', onUrl })
    expect(accessToken).toHaveBeenCalledTimes(2)
  })

  it('propagates cancelled or failed login without retrying', async () => {
    vi.mocked(accessToken).mockReturnValue(Effect.fail(new CliError('No session', 'authentication')))
    vi.mocked(login).mockReturnValue(Effect.fail(new CliError('Cancelled', 'authentication')))
    await expect(connect('', vi.fn())).rejects.toThrow('Cancelled')
    expect(accessToken).toHaveBeenCalledTimes(1)
  })

  it('prefers an existing token over OAuth, with shell precedence over .env', async () => {
    vi.stubEnv('VITE_INALIA_API_KEY', ' shell-secret ')
    const connection = await connect('VITE_INALIA_API_KEY=deck-secret', vi.fn())
    expect(connection).toEqual({ endpoint: 'https://api.inalia.app', token: 'shell-secret', auth: 'token' })
    expect(accessToken).not.toHaveBeenCalled()
    expect(login).not.toHaveBeenCalled()
  })

  it('uses a deck token even if the deck previously selected OAuth', async () => {
    expect((await connect('VITE_INALIA_AUTH=oauth\nVITE_INALIA_API_KEY="deck\\$secret"', vi.fn())).token).toBe('deck$secret')
    expect(login).not.toHaveBeenCalled()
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
