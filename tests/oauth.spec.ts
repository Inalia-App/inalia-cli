import type { LoginOptions } from '../src/oauth/client'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Layer } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accessToken as accessTokenEffect, login as loginEffect, logout as logoutEffect, pkceChallenge, trustedUrl } from '../src/oauth/client'
import { credentialPath, normalizeEndpoint, OAuthStoreLive, readCredentials as readCredentialsEffect, saveCredentials as saveCredentialsEffect } from '../src/oauth/store'
import { FilesLive, Http } from '../src/services'
import { envLayer, run } from './effect'

const endpoint = 'https://inalia.example'
const request = vi.fn<typeof Http.Service.request>()
let directory: string
let oauthEndpoint: string | undefined
const origins = [
  [endpoint, 'https://oauth.example'],
  ['https://api.inalia.app', 'https://oauth.inalia.app'],
] as const

const testLayer = () => {
  const env = envLayer({ XDG_CONFIG_HOME: directory, INALIA_OAUTH_ENDPOINT: oauthEndpoint })
  const store = OAuthStoreLive.pipe(Layer.provide(Layer.mergeAll(FilesLive, env)))
  return Layer.mergeAll(env, store, Layer.succeed(Http, { request }))
}

const withLayer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  run(effect.pipe(Effect.provide(testLayer())) as Effect.Effect<A, E, never>)

const accessToken = (value: string) => withLayer(accessTokenEffect(value))
const logout = (value?: string) => withLayer(logoutEffect(value))
const readCredentials = (value: string) => withLayer(readCredentialsEffect(value))
const saveCredentials = (...args: Parameters<typeof saveCredentialsEffect>) => withLayer(saveCredentialsEffect(...args))
const login = ({ onUrl, ...options }: Omit<LoginOptions, 'onUrl'> & { onUrl?: (message: string) => void } = {}) =>
  withLayer(loginEffect({ ...options, ...(onUrl ? { onUrl: message => Effect.sync(() => onUrl(message)) } : {}) }))

beforeEach(async () => {
  vi.resetAllMocks()
  oauthEndpoint = endpoint
  directory = await mkdtemp(join(tmpdir(), 'inalia-oauth-'))
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

const json = (data: unknown) => Effect.succeed({ ok: true, status: 200, data })

function callbackRequest(url: URL) {
  get(url, response => response.resume()).on('error', () => {})
}

describe('OAuth client', () => {
  it('discovers hosted OAuth separately from the API origin', async () => {
    oauthEndpoint = undefined
    expect(normalizeEndpoint()).toBe('https://api.inalia.app')
    request.mockReturnValue(Effect.succeed({ ok: false, status: 503, data: undefined }))
    await expect(login({ open: false })).rejects.toThrow('HTTP 503')
    expect(request).toHaveBeenCalledWith(
      'https://oauth.inalia.app/.well-known/oauth-authorization-server',
      expect.any(Object),
    )
  })

  it('uses the RFC 7636 S256 challenge', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'))
      .toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  })

  it('rejects insecure origins and OAuth endpoint substitution', () => {
    for (const value of ['http://inalia.example', 'https://user:secret@inalia.example', 'https://inalia.example/path', 'https://inalia.example/?query=1'])
      expect(() => normalizeEndpoint(value)).toThrow()
    expect(normalizeEndpoint('http://127.0.0.1:8000')).toBe('http://127.0.0.1:8000')
    expect(() => trustedUrl('https://attacker.example/token', endpoint)).toThrow()
  })

  it('stores credentials privately outside the deck and separates origins', async () => {
    await saveCredentials(endpoint, {
      client_id: 'client',
      access_token: 'access',
      refresh_token: 'refresh',
      token_endpoint: `${endpoint}/token`,
      expires_at: Date.now() + 3600000,
      scopes: ['slidev:read'],
    })
    const path = credentialPath(endpoint, directory)
    expect(path).toContain(directory)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await readCredentials(endpoint)).access_token).toBe('access')
    await expect(readCredentials('https://other.example')).rejects.toThrow('Sign in first')
  })

  it('rejects incomplete stored credentials with sign-in guidance', async () => {
    await saveCredentials(endpoint, {
      client_id: 'client',
      access_token: 'access',
      refresh_token: 'refresh',
      token_endpoint: `${endpoint}/token`,
      expires_at: Date.now() + 3600000,
      scopes: ['slidev:read'],
    })
    await writeFile(credentialPath(endpoint, directory), JSON.stringify({
      endpoint,
      client_id: 'client',
      access_token: 'access',
      refresh_token: 'refresh',
    }))
    await expect(readCredentials(endpoint)).rejects.toThrow('npx inalia auth login')
  })

  it.each(origins)('completes public-client PKCE login for %s without storing the verifier or a client secret', async (endpoint, issuer) => {
    oauthEndpoint = issuer
    request
      .mockReturnValueOnce(json({
        issuer,
        authorization_endpoint: `${endpoint}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        code_challenge_methods_supported: ['S256'],
      }))
      .mockReturnValueOnce(json({ client_id: 'public-client', token_endpoint_auth_method: 'none' }))
      .mockReturnValueOnce(json({
        access_token: 'access',
        refresh_token: 'refresh',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'slidev:read slidev:present',
      }))
    let authorization: URL
    await login({ endpoint, open: false, onUrl: (message: string) => {
      authorization = new URL(message.split('\n')[1])
      const callback = new URL(authorization.searchParams.get('redirect_uri')!)
      callback.searchParams.set('state', authorization.searchParams.get('state')!)
      callback.searchParams.set('code', 'approved-code')
      const invalid = new URL(callback)
      invalid.searchParams.set('state', 'wrong-state')
      get(invalid, (response) => {
        expect(response.statusCode).toBe(400)
        response.resume()
        response.once('end', () => callbackRequest(callback))
      }).on('error', () => {})
    } })
    expect(authorization!.origin).toBe(endpoint)
    expect(request.mock.calls[1][0]).toBe(`${issuer}/register`)
    expect(request.mock.calls[2][0]).toBe(`${issuer}/token`)
    expect(authorization!.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authorization!.searchParams.get('scope')).toBe('slidev:read slidev:present')
    const exchange = request.mock.calls[2][1]?.body as URLSearchParams
    expect(exchange.get('client_secret')).toBeNull()
    expect(pkceChallenge(exchange.get('code_verifier')!)).toBe(authorization!.searchParams.get('code_challenge'))
    const stored = await readFile(credentialPath(endpoint, directory), 'utf8')
    expect(stored).not.toContain('code_verifier')
    expect(stored).not.toContain('client_secret')
  })

  it('reports denied consent without saving credentials', async () => {
    request
      .mockReturnValueOnce(json({
        issuer: endpoint,
        authorization_endpoint: `${endpoint}/authorize`,
        token_endpoint: `${endpoint}/token`,
        registration_endpoint: `${endpoint}/register`,
        code_challenge_methods_supported: ['S256'],
      }))
      .mockReturnValueOnce(json({ client_id: 'public-client', token_endpoint_auth_method: 'none' }))
    await expect(login({ endpoint, open: false, onUrl: (message: string) => {
      const authorization = new URL(message.split('\n')[1])
      const callback = new URL(authorization.searchParams.get('redirect_uri')!)
      callback.searchParams.set('state', authorization.searchParams.get('state')!)
      callback.searchParams.set('error', 'access_denied')
      callbackRequest(callback)
    } })).rejects.toThrow('denied')
    await expect(readCredentials(endpoint)).rejects.toThrow('Sign in first')
  })

  it.each(origins)('refreshes expired credentials once across concurrent requests for %s and persists rotation', async (endpoint, issuer) => {
    oauthEndpoint = issuer
    await saveCredentials(endpoint, {
      client_id: 'client',
      access_token: 'expired',
      refresh_token: 'old-refresh',
      token_endpoint: `${issuer}/token`,
      expires_at: 0,
      scopes: ['slidev:read'],
    })
    request.mockReturnValue(json({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'slidev:read',
    }))
    expect(await Promise.all([accessToken(endpoint), accessToken(endpoint)])).toEqual(['new-access', 'new-access'])
    expect(request).toHaveBeenCalledTimes(1)
    expect((await readCredentials(endpoint)).refresh_token).toBe('new-refresh')
  })

  it.each([true, false])('removes local credentials after logout, even when remote revocation succeeds=%s', async (ok) => {
    await saveCredentials(endpoint, {
      client_id: 'client',
      access_token: 'access',
      refresh_token: 'refresh',
      token_endpoint: `${endpoint}/token`,
      expires_at: Date.now() + 3600000,
      scopes: ['slidev:read'],
    })
    request.mockReturnValue(Effect.succeed({ ok, status: ok ? 200 : 500, data: undefined }))
    if (ok)
      await logout(endpoint)
    else
      await expect(logout(endpoint)).rejects.toThrow('Local credentials were removed')
    await expect(readCredentials(endpoint)).rejects.toThrow('Sign in first')
  })

  it('does not silently downgrade permissions on refresh', async () => {
    await saveCredentials(endpoint, {
      client_id: 'client',
      access_token: 'expired',
      refresh_token: 'refresh',
      token_endpoint: `${endpoint}/token`,
      expires_at: 0,
      scopes: ['slidev:read', 'slidev:present'],
    })
    request.mockReturnValue(json({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'slidev:read',
    }))
    await expect(accessToken(endpoint)).rejects.toThrow('permissions')
    expect((await readCredentials(endpoint)).access_token).toBe('expired')
  })
})
