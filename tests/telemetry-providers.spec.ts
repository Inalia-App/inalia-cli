import { Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAnalytics } from '../src/telemetry/posthog'
import { createProviders as createProvidersEffect } from '../src/telemetry/providers'
import { createErrorReporting } from '../src/telemetry/sentry'
import { promise, run } from './effect'

const createProviders = promise(createProvidersEffect)

const analytics = vi.hoisted(() => ({ identify: vi.fn(), capture: vi.fn(), close: vi.fn() }))
const errors = vi.hoisted(() => ({ report: vi.fn(), close: vi.fn() }))
vi.mock('../src/telemetry/posthog', () => ({ createAnalytics: vi.fn() }))
vi.mock('../src/telemetry/sentry', () => ({ createErrorReporting: vi.fn() }))
const settings = { posthogApiKey: 'phc_test', posthogHost: 'https://eu.i.posthog.com', sentryDsn: 'https://public@sentry.example.com/1' }
beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(createAnalytics).mockReturnValue(analytics)
  vi.mocked(createErrorReporting).mockReturnValue(errors)
  analytics.close.mockReturnValue(Effect.void)
  errors.close.mockReturnValue(Effect.void)
})

describe('telemetry provider composition', () => {
  it('initializes adapters with only relevant configuration and a shared abort signal', async () => {
    const providers = await createProviders(settings, 'cli:uuid', 'auth login')
    const signal = vi.mocked(createAnalytics).mock.calls[0][2]
    expect(createAnalytics).toHaveBeenCalledWith({ apiKey: settings.posthogApiKey, host: settings.posthogHost }, 'cli:uuid', signal, 1000)
    expect(createErrorReporting).toHaveBeenCalledWith(settings.sentryDsn, 'auth login', signal, 1000)
    expect(providers.analytics).toBe(analytics)
    expect(providers.errors).toBe(errors)
    await run(providers.close())
    expect(analytics.close).toHaveBeenCalledOnce()
    expect(errors.close).toHaveBeenCalledOnce()
    expect(signal.aborted).toBe(true)
  })

  it.each(['posthog', 'sentry'] as const)('supports %s as the only configured adapter', async (provider) => {
    const providers = await createProviders({
      ...settings, posthogApiKey: provider === 'posthog' ? settings.posthogApiKey : '', sentryDsn: provider === 'sentry' ? settings.sentryDsn : '',
    }, 'cli:uuid', 'auth login')
    expect(createAnalytics).toHaveBeenCalledTimes(provider === 'posthog' ? 1 : 0)
    expect(createErrorReporting).toHaveBeenCalledTimes(provider === 'sentry' ? 1 : 0)
    expect(providers.analytics).toBe(provider === 'posthog' ? analytics : undefined)
    expect(providers.errors).toBe(provider === 'sentry' ? errors : undefined)
    await run(providers.close())
  })

  it.each(['posthog', 'sentry'] as const)('isolates %s initialization failures', async (provider) => {
    const factory = provider === 'posthog' ? vi.mocked(createAnalytics) : vi.mocked(createErrorReporting)
    factory.mockImplementationOnce(() => { throw new Error('offline') })
    const providers = await createProviders(settings, 'cli:uuid', 'auth login')
    expect(providers.analytics).toBe(provider === 'posthog' ? undefined : analytics)
    expect(providers.errors).toBe(provider === 'sentry' ? undefined : errors)
    await expect(run(providers.close())).resolves.toBeUndefined()
  })

  it('aborts requests and returns within the shared deadline even if both adapters stall', async () => {
    analytics.close.mockReturnValue(Effect.never)
    errors.close.mockReturnValue(Effect.never)
    await run(Effect.scoped(Effect.gen(function* () {
      const providers = yield* createProvidersEffect(settings, 'cli:uuid', 'auth login')
      const signal = vi.mocked(createAnalytics).mock.calls[0][2]
      const closing = yield* providers.close().pipe(Effect.forkChild)
      yield* TestClock.adjust('999 millis')
      expect(signal.aborted).toBe(false)
      expect(analytics.close).toHaveBeenCalledOnce()
      expect(errors.close).toHaveBeenCalledOnce()
      yield* TestClock.adjust('1 millis')
      yield* Fiber.join(closing)
      expect(signal.aborted).toBe(true)
    })).pipe(Effect.provide(TestClock.layer())))
  })

  it('still closes the other adapter if shutdown throws or rejects', async () => {
    analytics.close.mockImplementationOnce(() => { throw new Error('offline') })
    errors.close.mockReturnValueOnce(Effect.die(new Error('offline')))
    const providers = await createProviders(settings, 'cli:uuid', 'auth login')
    await expect(run(providers.close())).resolves.toBeUndefined()
    expect(errors.close).toHaveBeenCalledOnce()
  })
})
