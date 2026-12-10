import { afterEach, describe, expect, it, vi } from 'vitest'
import { destinations } from '../src/telemetry/destinations'

const bundled = {
  posthogApiKey: 'phc_public',
  posthogHost: 'https://eu.i.posthog.com',
  sentryDsn: 'https://public@sentry.example.com/1',
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('telemetry destinations', () => {
  it('returns the build-injected destinations directly', () => {
    vi.stubGlobal('__INALIA_TELEMETRY__', bundled)
    expect(destinations()).toBe(bundled)
  })

  it('ignores runtime environment overrides', () => {
    vi.stubGlobal('__INALIA_TELEMETRY__', bundled)
    vi.stubEnv('INALIA_POSTHOG_API_KEY', 'other-key')
    vi.stubEnv('INALIA_POSTHOG_HOST', 'https://other.example.com')
    vi.stubEnv('INALIA_SENTRY_DSN', 'https://other@example.com/2')
    vi.stubEnv('INALIA_ENDPOINT', 'http://localhost:8000')
    expect(destinations()).toEqual(bundled)
  })
})
