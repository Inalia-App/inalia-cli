import { Cause, Effect, Exit, Layer } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { run as cliRun } from '../src/commands'
import { connect } from '../src/connection'
import { CliError } from '../src/errors'
import { login, logout } from '../src/oauth/client'
import { Dependencies, Files, Terminal } from '../src/services'
import { fetchUsername, listTalks } from '../src/talks'
import { startTelemetry } from '../src/telemetry'
import { readPreference, savePreference } from '../src/telemetry/preferences'
import { run as runEffect } from './effect'

const telemetry = vi.hoisted(() => ({ identify: vi.fn(), stage: vi.fn(), finish: vi.fn() }))
vi.mock('../src/telemetry', () => ({ startTelemetry: vi.fn() }))
vi.mock('../src/telemetry/preferences', () => ({
  configPath: () => '/config/inalia/config.json',
  environmentOverride: () => undefined,
  readPreference: vi.fn(),
  savePreference: vi.fn(),
}))
vi.mock('../src/oauth/client', () => ({ login: vi.fn(), logout: vi.fn() }))
vi.mock('../src/connection', async importOriginal => ({
  ...await importOriginal<typeof import('../src/connection')>(),
  connect: vi.fn(),
}))
vi.mock('../src/talks', () => ({ fetchUsername: vi.fn(), listTalks: vi.fn() }))

const files = {
  read: vi.fn<typeof Files.Service.read>(),
  write: vi.fn<typeof Files.Service.write>(),
  access: vi.fn<typeof Files.Service.access>(),
  mkdir: vi.fn<typeof Files.Service.mkdir>(),
  chmod: vi.fn<typeof Files.Service.chmod>(),
  rename: vi.fn<typeof Files.Service.rename>(),
  remove: vi.fn<typeof Files.Service.remove>(),
  stat: vi.fn<typeof Files.Service.stat>(),
}

const terminal = {
  info: vi.fn<typeof Terminal.Service.info>(),
  success: vi.fn<typeof Terminal.Service.success>(),
  warn: vi.fn<typeof Terminal.Service.warn>(),
  error: vi.fn<typeof Terminal.Service.error>(),
  intro: vi.fn<typeof Terminal.Service.intro>(),
  outro: vi.fn<typeof Terminal.Service.outro>(),
  cancel: vi.fn<typeof Terminal.Service.cancel>(),
  select: vi.fn<typeof Terminal.Service.select>(),
  confirm: vi.fn<typeof Terminal.Service.confirm>(),
  spinner: vi.fn<typeof Terminal.Service.spinner>(),
  openBrowser: vi.fn<typeof Terminal.Service.openBrowser>(),
}

const dependencies = {
  install: vi.fn<typeof Dependencies.Service.install>(),
}

const TestServices = Layer.mergeAll(
  Layer.succeed(Files, files),
  Layer.succeed(Terminal, terminal),
  Layer.succeed(Dependencies, dependencies),
)

const run = (...args: string[]) => runEffect(Effect.exit(cliRun(args).pipe(Effect.provide(TestServices))))

beforeEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  vi.stubEnv('INALIA_ENDPOINT', 'https://dev.example')
  vi.mocked(startTelemetry).mockReturnValue(Effect.succeed(telemetry))
  telemetry.identify.mockReturnValue(Effect.void)
  telemetry.stage.mockReturnValue(Effect.void)
  telemetry.finish.mockReturnValue(Effect.void)
  vi.mocked(login).mockReturnValue(Effect.succeed(undefined))
  vi.mocked(logout).mockReturnValue(Effect.void)
  vi.mocked(savePreference).mockReturnValue(Effect.succeed(undefined))
  files.access.mockReturnValue(Effect.void)
  files.write.mockReturnValue(Effect.void)
  files.read.mockImplementation(path => Effect.succeed(path.endsWith('slides.md') ? '---\ntheme: default\n---\n' : '# Keep\nOTHER=value\n'))
  dependencies.install.mockReturnValue(Effect.void)
  for (const fn of [terminal.info, terminal.success, terminal.warn, terminal.error, terminal.intro, terminal.outro, terminal.cancel, terminal.openBrowser])
    fn.mockReturnValue(Effect.void)
  terminal.select.mockReturnValue(Effect.succeed('7'))
  terminal.spinner.mockReturnValue({ start: vi.fn(), message: vi.fn(), stop: vi.fn() })
  vi.mocked(connect).mockReturnValue(Effect.succeed({ endpoint: 'https://dev.example', token: 'oauth-secret', auth: 'oauth' }))
  vi.mocked(fetchUsername).mockReturnValue(Effect.succeed('owner'))
  vi.mocked(listTalks).mockReturnValue(Effect.succeed([{ number: 7, title: 'Talk' }]))
})

describe('CLI commands', () => {
  it('moves sign-in under auth and preserves login options', async () => {
    expect(Exit.isSuccess(await run('auth', 'login', '--no-open', '--read-only'))).toBe(true)
    expect(login).toHaveBeenCalledWith({ endpoint: 'https://dev.example', open: false, readOnly: true, onUrl: expect.any(Function) })
    expect(telemetry.identify).toHaveBeenCalledWith()
    expect(vi.mocked(login).mock.invocationCallOrder[0]).toBeLessThan(telemetry.identify.mock.invocationCallOrder[0])
  })

  it('moves sign-out under auth', async () => {
    expect(Exit.isSuccess(await run('auth', 'logout'))).toBe(true)
    expect(logout).toHaveBeenCalledWith('https://dev.example')
    expect(telemetry.identify).toHaveBeenCalledWith()
    expect(telemetry.identify.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(logout).mock.invocationCallOrder[0])
  })

  it('selects a talk using OAuth and persists only deck configuration', async () => {
    expect(Exit.isSuccess(await run('talk', 'select'))).toBe(true)
    expect(telemetry.identify).toHaveBeenCalledWith({ endpoint: 'https://dev.example', token: 'oauth-secret', auth: 'oauth' })
    expect(fetchUsername).toHaveBeenCalledWith('https://dev.example', 'oauth-secret', 'oauth')
    expect(listTalks).toHaveBeenCalledWith('https://dev.example', 'owner', 'oauth-secret', 'oauth')
    expect(files.write).toHaveBeenCalledWith(expect.stringContaining('.env'), expect.stringContaining('VITE_INALIA_TALK_NUMBER="7"'), { mode: 0o600 })
    const saved = files.write.mock.calls[0][1]
    expect(saved).toContain('# Keep\nOTHER=value')
    expect(saved).not.toContain('VITE_INALIA_AUTH')
    expect(saved).not.toContain('VITE_INALIA_API_KEY')
    expect(saved).not.toContain('oauth-secret')
    expect(saved).not.toContain('ENDPOINT')
    expect(saved).not.toContain('VITE_INALIA_USERNAME')
  })

  it('runs the shared selection in explicit setup and updates slides', async () => {
    expect(Exit.isSuccess(await run('slidev', 'setup'))).toBe(true)
    expect(connect).toHaveBeenCalledTimes(1)
    expect(files.write).toHaveBeenCalledWith(expect.stringContaining('slides.md'), expect.stringContaining('slidev-addon-inalia'))
  })

  it('fails with a typed configuration error when slides.md frontmatter is invalid', async () => {
    files.read.mockImplementation(path => Effect.succeed(path.endsWith('slides.md') ? '---\naddons: [\n---\n' : ''))
    const exit = await run('slidev', 'setup')
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.hasDies(exit.cause)).toBe(false)
      const error = Cause.squash(exit.cause)
      expect(error).toBeInstanceOf(CliError)
      expect((error as CliError).category).toBe('configuration')
    }
    expect(files.write).not.toHaveBeenCalledWith(expect.stringContaining('slides.md'), expect.anything())
  })

  it.each(['cancel', 'empty', 'failure'])('does not change files on %s', async (scenario) => {
    if (scenario === 'cancel')
      terminal.select.mockReturnValue(Effect.succeed(Symbol('cancel')))
    if (scenario === 'empty')
      vi.mocked(listTalks).mockReturnValue(Effect.succeed([]))
    if (scenario === 'failure')
      vi.mocked(listTalks).mockReturnValue(Effect.fail(new CliError('Unavailable', 'connection')))
    const exit = await run('talk', 'select')
    expect(Exit.isFailure(exit)).toBe(scenario === 'failure')
    expect(files.write).not.toHaveBeenCalled()
  })

  it.each([['login'], ['logout'], ['select-talk'], ['setup'], ['slidev', 'setup', '--endpoint', 'https://other.example']])('rejects obsolete commands or options: %j', async (...args) => {
    const exit = await run(...args)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(login).not.toHaveBeenCalled()
    expect(files.write).not.toHaveBeenCalled()
    expect(startTelemetry).not.toHaveBeenCalled()
  })

  it('tracks setup only once and distinguishes dependency-install partial success', async () => {
    dependencies.install.mockReturnValue(Effect.fail(new CliError('offline', 'dependency')))
    expect(Exit.isSuccess(await run('slidev', 'setup'))).toBe(true)
    expect(startTelemetry).toHaveBeenCalledExactlyOnceWith('slidev setup')
    expect(telemetry.finish).toHaveBeenCalledWith('partial', undefined)
    expect(telemetry.stage).toHaveBeenLastCalledWith('dependency_install')
  })

  it.each(['cancelled', 'skipped', 'failed'] as const)('reports selection outcome %s', async (outcome) => {
    const error = new CliError('Unavailable', 'connection')
    if (outcome === 'cancelled')
      terminal.select.mockReturnValue(Effect.succeed(Symbol('cancel')))
    if (outcome === 'skipped')
      vi.mocked(listTalks).mockReturnValue(Effect.succeed([]))
    if (outcome === 'failed')
      vi.mocked(listTalks).mockReturnValue(Effect.fail(error))
    await run('talk', 'select')
    expect(telemetry.finish).toHaveBeenCalledWith(outcome, outcome === 'failed' ? error : undefined)
  })

  it.each([['enable', true], ['disable', false], ['reset', undefined]] as const)('manages %s without prompting or sending telemetry', async (command, enabled) => {
    expect(Exit.isSuccess(await run('telemetry', command))).toBe(true)
    expect(savePreference).toHaveBeenCalledExactlyOnceWith(enabled)
    expect(startTelemetry).not.toHaveBeenCalled()
  })

  it('shows telemetry status without initializing providers', async () => {
    vi.mocked(readPreference).mockReturnValue(Effect.succeed({ enabled: false }))
    expect(Exit.isSuccess(await run('telemetry', 'status'))).toBe(true)
    expect(terminal.info).toHaveBeenCalledWith('Stored telemetry: disabled')
    expect(terminal.info).toHaveBeenCalledWith('Effective telemetry: disabled')
    expect(startTelemetry).not.toHaveBeenCalled()
  })

  it.each([['--help'], ['--version'], ['auth', '--help'], ['talk', 'select', '--help'], ['auth', 'login', '--unknown']])('does not start telemetry for help, version, or invalid options: %j', async (...args) => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    await run(...args)
    expect(startTelemetry).not.toHaveBeenCalled()
    output.mockRestore()
  })

  it('shows help instead of starting setup without a command', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(Exit.isSuccess(await run())).toBe(true)
    expect(connect).not.toHaveBeenCalled()
    expect(startTelemetry).not.toHaveBeenCalled()
    expect(output).toHaveBeenCalledWith(expect.stringContaining('slidev'))
    output.mockRestore()
  })
})
