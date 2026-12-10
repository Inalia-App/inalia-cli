import process from 'node:process'
import { Effect } from 'effect'
import { run as cliRun } from '../src/commands'
import { CliError } from '../src/errors'
import { run as runEffect } from './effect'
import * as p from '@clack/prompts'
import { addDependency } from 'nypm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { connect } from '../src/connection'
import { login, logout } from '../src/oauth/client'
import { fetchUsername, listTalks } from '../src/talks'
import { startTelemetry } from '../src/telemetry'
import { readPreference, savePreference } from '../src/telemetry/preferences'

const telemetry = vi.hoisted(() => ({ identify: vi.fn(), stage: vi.fn(), finish: vi.fn() }))
vi.mock('../src/telemetry', () => ({ startTelemetry: vi.fn() }))
vi.mock('../src/telemetry/preferences', () => ({
  configPath: () => '/config/inalia/config.json',
  environmentOverride: () => undefined,
  readPreference: vi.fn(),
  savePreference: vi.fn(),
}))

const files = vi.hoisted(() => ({ readFile: vi.fn(), writeFile: vi.fn(), access: vi.fn() }))
vi.mock('node:fs/promises', () => ({ ...files, default: files }))
vi.mock('nypm', () => ({ addDependency: vi.fn() }))
vi.mock('../src/oauth/client', () => ({ login: vi.fn(), logout: vi.fn() }))
vi.mock('../src/connection', async importOriginal => ({
  ...await importOriginal<typeof import('../src/connection')>(),
  connect: vi.fn(),
}))
vi.mock('../src/talks', () => ({ fetchUsername: vi.fn(), listTalks: vi.fn() }))
vi.mock('@clack/prompts', () => ({
  intro: vi.fn(),
  outro: vi.fn(),
  cancel: vi.fn(),
  select: vi.fn(),
  isCancel: (value: unknown) => typeof value === 'symbol',
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn() },
  spinner: () => ({ start: vi.fn(), message: vi.fn(), stop: vi.fn() }),
}))

async function run(...args: string[]) {
  try {
    await runEffect(cliRun(args))
  }
  catch {
    process.exitCode = 1
  }
}

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  vi.stubEnv('INALIA_ENDPOINT', 'https://dev.example')
  process.exitCode = 0
  vi.mocked(startTelemetry).mockReturnValue(Effect.succeed(telemetry))
  telemetry.identify.mockReturnValue(Effect.void)
  telemetry.stage.mockReturnValue(Effect.void)
  telemetry.finish.mockReturnValue(Effect.void)
  vi.mocked(login).mockReturnValue(Effect.succeed(undefined))
  vi.mocked(logout).mockReturnValue(Effect.void)
  vi.mocked(savePreference).mockReturnValue(Effect.succeed(undefined))
  files.access.mockResolvedValue(undefined)
  files.writeFile.mockResolvedValue(undefined)
  vi.mocked(addDependency).mockResolvedValue(undefined)
  files.readFile.mockImplementation(async (path: string) => path.endsWith('slides.md') ? '---\ntheme: default\n---\n' : '# Keep\nOTHER=value\n')
  vi.mocked(connect).mockReturnValue(Effect.succeed({ endpoint: 'https://dev.example', token: 'oauth-secret', auth: 'oauth' }))
  vi.mocked(fetchUsername).mockReturnValue(Effect.succeed('owner'))
  vi.mocked(listTalks).mockReturnValue(Effect.succeed([{ number: 7, title: 'Talk' }]))
  vi.mocked(p.select).mockResolvedValue('7')
})

describe('cli commands', () => {
  it('moves sign-in under auth and preserves login options', async () => {
    await run('auth', 'login', '--no-open', '--read-only')
    expect(login).toHaveBeenCalledWith({ endpoint: 'https://dev.example', open: false, readOnly: true, onUrl: expect.any(Function) })
    expect(telemetry.identify).toHaveBeenCalledWith()
    expect(vi.mocked(login).mock.invocationCallOrder[0]).toBeLessThan(telemetry.identify.mock.invocationCallOrder[0])
  })

  it('moves sign-out under auth', async () => {
    await run('auth', 'logout')
    expect(logout).toHaveBeenCalledWith('https://dev.example')
    expect(telemetry.identify).toHaveBeenCalledWith()
    expect(telemetry.identify.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(logout).mock.invocationCallOrder[0])
  })

  it('selects a talk using OAuth and persists only deck configuration', async () => {
    await run('talk', 'select')
    expect(telemetry.identify).toHaveBeenCalledWith({ endpoint: 'https://dev.example', token: 'oauth-secret', auth: 'oauth' })
    expect(fetchUsername).toHaveBeenCalledWith('https://dev.example', 'oauth-secret', 'oauth')
    expect(listTalks).toHaveBeenCalledWith('https://dev.example', 'owner', 'oauth-secret', 'oauth')
    expect(files.writeFile).toHaveBeenCalledWith(expect.stringContaining('.env'), expect.stringContaining('VITE_INALIA_TALK_NUMBER="7"'), expect.any(Object))
    const saved = files.writeFile.mock.calls[0][1]
    expect(saved).toContain('# Keep\nOTHER=value')
    expect(saved).not.toContain('VITE_INALIA_AUTH')
    expect(saved).not.toContain('VITE_INALIA_API_KEY')
    expect(saved).not.toContain('oauth-secret')
    expect(saved).not.toContain('ENDPOINT')
    expect(saved).not.toContain('VITE_INALIA_USERNAME')
  })

  it('runs the shared selection in explicit setup and updates slides', async () => {
    await run('slidev', 'setup')
    expect(connect).toHaveBeenCalledTimes(1)
    expect(files.writeFile).toHaveBeenCalledWith(expect.stringContaining('slides.md'), expect.stringContaining('slidev-addon-inalia'), expect.objectContaining({ encoding: 'utf8' }))
  })

  it.each(['cancel', 'empty', 'failure'])('does not change files on %s', async (scenario) => {
    if (scenario === 'cancel')
      vi.mocked(p.select).mockResolvedValue(Symbol('cancel'))
    if (scenario === 'empty')
      vi.mocked(listTalks).mockReturnValue(Effect.succeed([]))
    if (scenario === 'failure')
      vi.mocked(listTalks).mockReturnValue(Effect.fail(new CliError('Unavailable', 'connection')))
    await run('talk', 'select')
    expect(files.writeFile).not.toHaveBeenCalled()
    if (scenario === 'failure')
      process.exitCode = 0
  })

  it.each([['login'], ['logout'], ['select-talk'], ['setup'], ['slidev', 'setup', '--endpoint', 'https://other.example']])('rejects obsolete commands or options: %j', async (...args) => {
    await run(...args)
    expect(process.exitCode).toBe(1)
    expect(login).not.toHaveBeenCalled()
    expect(files.writeFile).not.toHaveBeenCalled()
    expect(startTelemetry).not.toHaveBeenCalled()
    process.exitCode = 0
  })

  it('tracks setup only once and distinguishes dependency-install partial success', async () => {
    vi.mocked(addDependency).mockRejectedValue(new Error('offline'))
    await run('slidev', 'setup')
    expect(startTelemetry).toHaveBeenCalledExactlyOnceWith('slidev setup')
    expect(telemetry.finish).toHaveBeenCalledWith('partial', undefined)
    expect(telemetry.stage).toHaveBeenLastCalledWith('dependency_install')
  })

  it.each(['cancelled', 'skipped', 'failed'] as const)('reports selection outcome %s', async (outcome) => {
    const error = new CliError('Unavailable', 'connection')
    if (outcome === 'cancelled')
      vi.mocked(p.select).mockResolvedValue(Symbol('cancel'))
    if (outcome === 'skipped')
      vi.mocked(listTalks).mockReturnValue(Effect.succeed([]))
    if (outcome === 'failed')
      vi.mocked(listTalks).mockReturnValue(Effect.fail(error))
    await run('talk', 'select')
    expect(telemetry.finish).toHaveBeenCalledWith(outcome, outcome === 'failed' ? error : undefined)
    process.exitCode = 0
  })

  it.each([['enable', true], ['disable', false], ['reset', undefined]] as const)('manages %s without prompting or sending telemetry', async (command, enabled) => {
    await run('telemetry', command)
    expect(savePreference).toHaveBeenCalledExactlyOnceWith(enabled)
    expect(startTelemetry).not.toHaveBeenCalled()
  })

  it('shows telemetry status without initializing providers', async () => {
    vi.mocked(readPreference).mockReturnValue(Effect.succeed({ enabled: false }))
    await run('telemetry', 'status')
    expect(p.log.info).toHaveBeenCalledWith('Stored telemetry: disabled')
    expect(p.log.info).toHaveBeenCalledWith('Effective telemetry: disabled')
    expect(startTelemetry).not.toHaveBeenCalled()
  })

  it.each([['--help'], ['--version'], ['auth', '--help'], ['talk', 'select', '--help'], ['auth', 'login', '--unknown']])('does not start telemetry for help, version, or invalid options: %j', async (...args) => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    await run(...args)
    expect(startTelemetry).not.toHaveBeenCalled()
    output.mockRestore()
    process.exitCode = 0
  })

  it('shows help instead of starting setup without a command', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    await run()
    expect(connect).not.toHaveBeenCalled()
    expect(startTelemetry).not.toHaveBeenCalled()
    expect(output).toHaveBeenCalledWith(expect.stringContaining('slidev'))
    output.mockRestore()
  })
})
