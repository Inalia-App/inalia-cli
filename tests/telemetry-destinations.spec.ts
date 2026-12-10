import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { destinations } from '../src/telemetry/destinations'

beforeEach(() => {
  vi.stubEnv('INALIA_POSTHOG_API_KEY', 'phc_public')
  vi.stubEnv('INALIA_POSTHOG_HOST', 'https://eu.i.posthog.com')
  vi.stubEnv('INALIA_SENTRY_DSN', 'https://public@sentry.example.com/1')
})
afterEach(() => vi.unstubAllEnvs())

describe('telemetry destinations', () => {
  it('accepts public ingestion credentials and does not depend on the Inalia API endpoint', () => {
    vi.stubEnv('INALIA_ENDPOINT', 'http://localhost:8000')
    expect(destinations()).toEqual({ posthogApiKey: 'phc_public', posthogHost: 'https://eu.i.posthog.com', sentryDsn: 'https://public@sentry.example.com/1' })
  })

  it('rejects personal PostHog API keys', () => {
    vi.stubEnv('INALIA_POSTHOG_API_KEY', 'phx_private')
    expect(destinations().posthogApiKey).toBe('')
  })

  it.each(['http://example.com', 'https://user:secret@example.com', 'https://example.com/path', 'https://example.com/?token=secret'])('rejects unsafe PostHog host %s', (host) => {
    vi.stubEnv('INALIA_POSTHOG_HOST', host)
    expect(destinations().posthogApiKey).toBe('')
    expect(destinations().sentryDsn).not.toBe('')
  })

  it.each(['invalid', 'http://public@example.com/1', 'https://public:secret@example.com/1', 'https://public@example.com/1?secret=yes'])('rejects invalid Sentry DSN %s independently', (dsn) => {
    vi.stubEnv('INALIA_SENTRY_DSN', dsn)
    expect(destinations().sentryDsn).toBe('')
    expect(destinations().posthogApiKey).not.toBe('')
  })
})
