import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Terminal } from '../src/services'
import { configPath, consent as consentEffect, environmentOverride, readPreference as readPreferenceEffect, savePreference as savePreferenceEffect } from '../src/telemetry/preferences'
import { promise, run } from './effect'

const confirm = vi.fn<typeof Terminal.Service.confirm>()
const terminal = { confirm } as unknown as typeof Terminal.Service
const consent = (interactive?: boolean) => run(consentEffect(interactive).pipe(Effect.provideService(Terminal, terminal)))
const readPreference = promise(readPreferenceEffect)
const savePreference = promise(savePreferenceEffect)

let directory: string

beforeEach(async () => {
  vi.resetAllMocks()
  directory = await mkdtemp(join(tmpdir(), 'inalia-telemetry-'))
  vi.stubEnv('XDG_CONFIG_HOME', directory)
  vi.stubEnv('INALIA_TELEMETRY', undefined)
  vi.stubEnv('DO_NOT_TRACK', undefined)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(directory, { recursive: true, force: true })
})

describe('telemetry preferences', () => {
  it.each([true, false])('asks once and privately persists an explicit %s', async (enabled) => {
    confirm.mockReturnValue(Effect.succeed(enabled))
    expect(await readPreference()).toBeUndefined()
    expect((await consent(true)).enabled).toBe(enabled)
    expect((await consent(true)).enabled).toBe(enabled)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ initialValue: false }))
    const stored = await readPreference()
    expect(stored?.installationId).toEqual(enabled ? expect.any(String) : undefined)
    expect((await stat(configPath())).mode & 0o777).toBe(0o600)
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
    vi.stubEnv('CI', 'true')
    const input = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
    const output = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
    try {
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true })
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
      expect(await consent()).toEqual({ enabled: false })
      expect(confirm).not.toHaveBeenCalled()
      expect(await readPreference()).toBeUndefined()
    }
    finally {
      if (input)
        Object.defineProperty(process.stdin, 'isTTY', input)
      else
        Reflect.deleteProperty(process.stdin, 'isTTY')
      if (output)
        Object.defineProperty(process.stdout, 'isTTY', output)
      else
        Reflect.deleteProperty(process.stdout, 'isTTY')
    }
  })

  it('uses the saved opt-in in non-interactive sessions', async () => {
    const stored = await savePreference(true)
    expect(await consent(false)).toEqual(stored)
    expect(confirm).not.toHaveBeenCalled()
  })

  it('preserves unrelated configuration and forgets identity when disabled or reset', async () => {
    await savePreference(true)
    const first = await readPreference()
    const config = JSON.parse(await readFile(configPath(), 'utf8'))
    await writeFile(configPath(), JSON.stringify({ ...config, other: { keep: true } }))
    expect(await savePreference(true)).toEqual(first)
    await savePreference(false)
    expect(await readPreference()).toEqual({ enabled: false })
    expect(await readFile(configPath(), 'utf8')).not.toContain(first!.installationId!)
    await savePreference(true)
    expect((await readPreference())?.installationId).not.toBe(first?.installationId)
    await savePreference(undefined)
    expect(await readPreference()).toBeUndefined()
    expect(JSON.parse(await readFile(configPath(), 'utf8'))).toEqual({ other: { keep: true } })
  })

  it.each(['0', '1'])('applies environment override %s without changing disk', async (value) => {
    const saved = await savePreference(value !== '1')
    const before = await readFile(configPath(), 'utf8')
    vi.stubEnv('INALIA_TELEMETRY', value)
    expect(environmentOverride()).toBe(value === '1')
    expect((await consent(true)).enabled).toBe(value === '1')
    expect(await readFile(configPath(), 'utf8')).toBe(before)
    expect(await readPreference()).toEqual(saved)
    expect(confirm).not.toHaveBeenCalled()
  })

  it('gives DO_NOT_TRACK priority over opt-in and does not create config', async () => {
    vi.stubEnv('INALIA_TELEMETRY', '1')
    vi.stubEnv('DO_NOT_TRACK', '1')
    expect(await consent(true)).toEqual({ enabled: false })
    expect(confirm).not.toHaveBeenCalled()
    expect(await readPreference()).toBeUndefined()
  })

  it('uses an ephemeral identity for an environment-only opt-in', async () => {
    vi.stubEnv('INALIA_TELEMETRY', '1')
    const first = await consent(false)
    expect(first.enabled).toBe(true)
    expect(first.installationId).toEqual(expect.any(String))
    expect((await consent(false)).installationId).not.toBe(first.installationId)
    expect(await readPreference()).toBeUndefined()
  })

  it.each(['garbage', '[]', '{"telemetry":{"enabled":"yes"}}', '{"telemetry":{"enabled":true,"installationId":"user@example.com"}}'])('fails closed for malformed configuration %s', async (value) => {
    await savePreference(false)
    await writeFile(configPath(), value)
    expect(await consent(true)).toEqual({ enabled: false })
    expect(confirm).not.toHaveBeenCalled()
  })

  it('rejects invalid overrides instead of falling back to stored opt-in', async () => {
    await savePreference(true)
    vi.stubEnv('INALIA_TELEMETRY', 'invalid')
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
