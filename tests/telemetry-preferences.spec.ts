import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Layer } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Terminal } from '../src/services'
import { configPath as configPathEffect, consent as consentEffect, environmentOverride as environmentOverrideEffect, readPreference as readPreferenceEffect, savePreference as savePreferenceEffect } from '../src/telemetry/preferences'
import { envLayer, run } from './effect'

const confirm = vi.fn<typeof Terminal.Service.confirm>()
const terminal = { confirm } as unknown as typeof Terminal.Service
let directory: string
let env: Record<string, string | undefined>
let isTTY: boolean

const testLayer = () => Layer.mergeAll(envLayer(env, isTTY), Layer.succeed(Terminal, terminal))
const withLayer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  run(effect.pipe(Effect.provide(testLayer())) as Effect.Effect<A, E, never>)

const configPath = () => withLayer(configPathEffect)
const environmentOverride = () => withLayer(environmentOverrideEffect)
const consent = (interactive?: boolean) => withLayer(consentEffect(interactive))
const readPreference = () => withLayer(readPreferenceEffect())
const savePreference = (enabled: boolean | undefined) => withLayer(savePreferenceEffect(enabled))

beforeEach(async () => {
  vi.resetAllMocks()
  directory = await mkdtemp(join(tmpdir(), 'inalia-telemetry-'))
  env = { XDG_CONFIG_HOME: directory }
  isTTY = false
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

describe('telemetry preferences', () => {
  it.each([true, false])('asks once and privately persists an explicit %s', async (enabled) => {
    confirm.mockReturnValue(Effect.succeed(enabled))
    expect(await readPreference()).toBeUndefined()
    expect((await consent(true)).enabled).toBe(enabled)
    expect((await consent(true)).enabled).toBe(enabled)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      initialValue: false,
      message: 'Help improve Inalia by sharing CLI and Slidev addon usage statistics and unexpected error reports? Authenticated usage is linked to your Inalia account.',
    }))
    const stored = await readPreference()
    expect(stored?.installationId).toEqual(enabled ? expect.any(String) : undefined)
    expect((await stat(await configPath())).mode & 0o777).toBe(0o600)
    expect((await stat(join(directory, 'inalia'))).mode & 0o777).toBe(0o700)
  })

  it('does not persist or send when the prompt is cancelled', async () => {
    confirm.mockReturnValue(Effect.succeed(Symbol('cancel')))
    expect(await consent(true)).toEqual({ enabled: false })
    expect(await readPreference()).toBeUndefined()
  })

  it('does not prompt or save an unset preference in non-interactive sessions', async () => {
    expect(await consent(false)).toEqual({ enabled: false })
    expect(await readPreference()).toBeUndefined()
    expect(confirm).not.toHaveBeenCalled()
  })

  it('does not prompt in CI even when both streams are terminals', async () => {
    env.CI = 'true'
    isTTY = true
    expect(await consent()).toEqual({ enabled: false })
    expect(confirm).not.toHaveBeenCalled()
    expect(await readPreference()).toBeUndefined()
  })

  it('uses the saved opt-in in non-interactive sessions', async () => {
    const stored = await savePreference(true)
    expect(await consent(false)).toEqual(stored)
    expect(confirm).not.toHaveBeenCalled()
  })

  it('preserves unrelated configuration and forgets identity when disabled or reset', async () => {
    await savePreference(true)
    const first = await readPreference()
    const path = await configPath()
    const config = JSON.parse(await readFile(path, 'utf8'))
    await writeFile(path, JSON.stringify({ ...config, other: { keep: true } }))
    expect(await savePreference(true)).toEqual(first)
    await savePreference(false)
    expect(await readPreference()).toEqual({ enabled: false })
    expect(await readFile(path, 'utf8')).not.toContain(first!.installationId!)
    await savePreference(true)
    expect((await readPreference())?.installationId).not.toBe(first?.installationId)
    await savePreference(undefined)
    expect(await readPreference()).toBeUndefined()
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ other: { keep: true } })
  })

  it.each(['0', '1'])('applies environment override %s without changing disk', async (value) => {
    const saved = await savePreference(value !== '1')
    const path = await configPath()
    const before = await readFile(path, 'utf8')
    env.INALIA_TELEMETRY = value
    expect(await environmentOverride()).toBe(value === '1')
    expect((await consent(true)).enabled).toBe(value === '1')
    expect(await readFile(path, 'utf8')).toBe(before)
    expect(await readPreference()).toEqual(saved)
    expect(confirm).not.toHaveBeenCalled()
  })

  it('gives DO_NOT_TRACK priority over opt-in and does not create config', async () => {
    env.INALIA_TELEMETRY = '1'
    env.DO_NOT_TRACK = '1'
    expect(await consent(true)).toEqual({ enabled: false })
    expect(confirm).not.toHaveBeenCalled()
    expect(await readPreference()).toBeUndefined()
  })

  it('uses an ephemeral identity for an environment-only opt-in', async () => {
    env.INALIA_TELEMETRY = '1'
    const first = await consent(false)
    expect(first.enabled).toBe(true)
    expect(first.installationId).toEqual(expect.any(String))
    expect((await consent(false)).installationId).not.toBe(first.installationId)
    expect(await readPreference()).toBeUndefined()
  })

  it.each(['garbage', '[]', '{"telemetry":{"enabled":"yes"}}', '{"telemetry":{"enabled":true,"installationId":"user@example.com"}}'])('fails closed for malformed configuration %s', async (value) => {
    await savePreference(false)
    await writeFile(await configPath(), value)
    expect(await consent(true)).toEqual({ enabled: false })
    expect(confirm).not.toHaveBeenCalled()
  })

  it('rejects invalid overrides instead of falling back to stored opt-in', async () => {
    await savePreference(true)
    env.INALIA_TELEMETRY = 'invalid'
    expect(await consent(true)).toEqual({ enabled: false })
  })

  it('does not enable telemetry if saving consent fails', async () => {
    confirm.mockImplementation(() => Effect.promise(async () => {
      await writeFile(join(directory, 'inalia'), 'blocked')
      return true
    }))
    expect(await consent(true)).toEqual({ enabled: false })
    expect(confirm).toHaveBeenCalledOnce()
  })
})
