import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createProviders as createProvidersEffect } from '../src/telemetry/providers'
import { promise, run } from './effect'
const createProviders = promise(createProvidersEffect)

function decode(body: RequestInit['body'], headers: RequestInit['headers']): string {
  const encoding = new Headers(headers).get('content-encoding')
  if (typeof body === 'string')
    return body
  const bytes = Buffer.from(body as ArrayBuffer)
  return encoding === 'gzip' ? gunzipSync(bytes).toString() : bytes.toString()
}

afterEach(() => vi.unstubAllGlobals())

describe('real SDK delivery with mocked HTTP', () => {
  it('sends allowlisted events directly and sanitizes the final serialized Sentry envelope', async () => {
    const requests: { url: string, body: string }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      requests.push({ url, body: decode(options.body, options.headers) })
      return new Response('{"status":1}', { status: 200 })
    }))
    const providers = await createProviders({
      posthogApiKey: 'phc_test',
      posthogHost: 'https://eu.i.posthog.com',
      sentryDsn: 'https://public@sentry.example.com/1',
    }, 'cli:00000000-0000-4000-8000-000000000001', 'auth login')
    expect(requests).toHaveLength(0)
    await run(providers.analytics!.capture('cli_command_started', {
      source: 'cli', cli_version: '0.1.3', node_version: '22.12.0', platform: 'linux', arch: 'x64',
      command: 'auth login', invocation_id: '00000000-0000-4000-8000-000000000002',
    }))
    await run(providers.errors!.report(new TypeError('Bearer secret /home/private/deck'), 'authentication'))
    await run(providers.close())
    const analytics = requests.find(request => request.url.startsWith('https://eu.i.posthog.com/'))
    const errors = requests.find(request => request.url.startsWith('https://sentry.example.com/api/1/envelope/'))
    expect(analytics).toBeDefined()
    expect(errors).toBeDefined()
    expect(analytics!.body).toContain('cli_command_started')
    expect(analytics!.body).toContain('cli:00000000-0000-4000-8000-000000000001')
    expect(analytics!.body).toContain('"process_person_profile":false')
    expect(analytics!.body).toContain('"$geoip_disable":true')
    expect(errors!.body).toContain('Unexpected CLI failure')
    expect(errors!.body).toContain('TypeError')
    const payload = JSON.parse(errors!.body.split('\n')[2])
    expect(payload).not.toHaveProperty('server_name')
    expect(payload).not.toHaveProperty('user')
    expect(payload).not.toHaveProperty('breadcrumbs')
    expect(payload).not.toHaveProperty('request')
    expect(JSON.stringify(requests)).not.toContain('secret')
    expect(JSON.stringify(requests)).not.toContain('/home/')
    expect(JSON.stringify(requests)).not.toContain('api.inalia.app')
  })
})
