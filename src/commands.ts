import type { Telemetry } from './telemetry'
import type { Command as CommandName, Outcome } from './telemetry/types'
import { resolve } from 'node:path'
import process from 'node:process'
import { Cause, Effect, Exit } from 'effect'
import { CliConfig, CliError as ParserError, Command, Flag, GlobalFlag } from 'effect/cli'
import packageJSON from '../package.json' with { type: 'json' }
import { connectionEnv, Connections } from './connection'
import { mergeInaliaEnv } from './env'
import { CliError, hasCode } from './errors'
import { addInaliaAddon } from './frontmatter'
import { OAuth } from './oauth/client'
import { Dependencies, Files, Terminal } from './services'
import { Talks } from './talks'
import { TelemetryService } from './telemetry'
import { TelemetryPreferences } from './telemetry/preferences'

const readEnvFile = Effect.gen(function* () {
  const files = yield* Files
  return yield* files.read(resolve(process.cwd(), '.env')).pipe(Effect.catch(error =>
    hasCode(error, 'ENOENT') ? Effect.succeed('') : Effect.fail(error)))
})

const selectTalk = Effect.fn('commands.selectTalk')(function* (telemetry: Telemetry) {
  const files = yield* Files
  const terminal = yield* Terminal
  const connections = yield* Connections
  const talksService = yield* Talks
  const content = yield* readEnvFile
  yield* telemetry.stage('authentication')
  const connection = yield* connections.connect(content, terminal.info)
  yield* telemetry.identify(connection)
  const { endpoint, token, auth } = connection
  yield* telemetry.stage('talk_list')
  const username = yield* talksService.fetchUsername(endpoint, token, auth)
  const talks = yield* talksService.listTalks(endpoint, username, token, auth)
  if (!talks.length) {
    yield* terminal.warn('No talks found. Create a talk in Inalia, then run this command again.')
    return 'skipped' as const
  }
  yield* telemetry.stage('talk_selection')
  const talkNumber = yield* terminal.select({
    message: 'Choose a talk:',
    options: talks.map(talk => ({ value: String(talk.number), label: `${talk.title} (#${talk.number})`, hint: talk.scheduled_at })),
  })
  if (typeof talkNumber === 'symbol') {
    yield* terminal.cancel('Selection cancelled. No deck files changed.')
    return 'cancelled' as const
  }
  yield* telemetry.stage('config_write')
  yield* files.write(resolve(process.cwd(), '.env'), mergeInaliaEnv(content, connectionEnv(connection, talkNumber)), { mode: 0o600 })
  return 'success' as const
})

export const runCommand = <E, R>(command: CommandName, action: (telemetry: Telemetry) => Effect.Effect<Outcome | void, E, R>) =>
  Effect.scoped(Effect.gen(function* () {
    const telemetryService = yield* TelemetryService
    const telemetry = yield* telemetryService.start(command)
    return yield* action(telemetry).pipe(Effect.onExit(exit => Exit.isSuccess(exit)
      ? telemetry.finish(exit.value || 'success', undefined)
      : telemetry.finish(Cause.hasInterruptsOnly(exit.cause) ? 'cancelled' : 'failed', Cause.hasInterruptsOnly(exit.cause) ? undefined : Cause.squash(exit.cause))))
  }))

const authLogin = Command.make('login', {
  open: Flag.Boolean('open').pipe(Flag.withDefault(true), Flag.withDescription('Open a browser (use --no-open to print the URL only)')),
  readOnly: Flag.Boolean('read-only').pipe(Flag.withDefault(false), Flag.withoutNegation, Flag.withDescription('Request live read access without permission to start talks')),
}, options => runCommand('auth login', telemetry => Effect.gen(function* () {
  const terminal = yield* Terminal
  const connections = yield* Connections
  const oauth = yield* OAuth
  yield* telemetry.stage('authentication')
  yield* oauth.login({ endpoint: yield* connections.cliEndpoint, open: options.open, readOnly: options.readOnly, onUrl: terminal.info })
  yield* telemetry.identify()
  yield* terminal.success('Signed in. Run npx inalia talk select to connect your deck.')
}))).pipe(Command.withDescription('Sign in to Inalia (credentials stay outside the deck)'))

const authLogout = Command.make('logout', {}, () => runCommand('auth logout', telemetry => Effect.gen(function* () {
  const terminal = yield* Terminal
  const connections = yield* Connections
  const oauth = yield* OAuth
  yield* telemetry.stage('authentication')
  yield* telemetry.identify()
  yield* oauth.logout(yield* connections.cliEndpoint)
  yield* terminal.success('Signed out of Inalia.')
}))).pipe(Command.withDescription('Revoke the current authorization and remove local credentials'))

const slidevSetup = Command.make('setup', {}, () => runCommand('slidev setup', telemetry => Effect.gen(function* () {
  const files = yield* Files
  const terminal = yield* Terminal
  const dependencies = yield* Dependencies
  yield* terminal.intro('🎯 Welcome to Slidev Addon Inalia Setup!')
  yield* files.access(resolve(process.cwd(), 'slides.md')).pipe(Effect.mapError(error => hasCode(error, 'ENOENT')
    ? new CliError('slides.md not found in current directory. Please run this command in your Slidev project directory.', 'configuration') : error))
  const selection = yield* selectTalk(telemetry)
  if (selection !== 'success')
    return selection
  const installSuccess = yield* Effect.scoped(Effect.gen(function* () {
    const spinner = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const spinner = terminal.spinner()
        spinner.start('📦 Installing slidev-addon-inalia...')
        return spinner
      }),
      (spinner, exit) => Effect.sync(() => spinner.stop(
        Exit.isSuccess(exit) ? '✅ Setup tasks completed!'
          : Cause.hasInterruptsOnly(exit.cause) ? 'Setup cancelled.'
            : 'Setup failed.',
      )),
    )
    yield* telemetry.stage('dependency_install')
    const installed = yield* dependencies.install('slidev-addon-inalia').pipe(Effect.as(true), Effect.catch(() => Effect.succeed(false)))
    yield* telemetry.stage('slides_write')
    yield* Effect.sync(() => spinner.message('📝 Updating slides.md...'))
    const path = resolve(process.cwd(), 'slides.md')
    const slides = yield* files.read(path)
    const updated = yield* Effect.try({
      try: () => addInaliaAddon(slides),
      catch: error => error instanceof CliError ? error : new CliError('Invalid slide frontmatter.', 'configuration', error),
    })
    yield* files.write(path, updated)
    return installed
  }))
  if (installSuccess)
    yield* terminal.success('Setup complete! Run your usual Slidev development command to start presenting.')
  else
    yield* terminal.warn('Setup partially complete. Install the package manually: npm install slidev-addon-inalia')
  yield* terminal.outro('🚀 Happy presenting with Inalia!')
  if (!installSuccess) {
    yield* telemetry.stage('dependency_install')
    return 'partial' as const
  }
}))).pipe(Command.withDescription('Install and configure Inalia for your presentation'))

const talkSelect = Command.make('select', {}, () => runCommand('talk select', telemetry => Effect.gen(function* () {
  const terminal = yield* Terminal
  yield* terminal.intro('🎤 Select your Inalia talk')
  const outcome = yield* selectTalk(telemetry)
  if (outcome === 'success')
    yield* terminal.outro('Talk saved to .env. Restart Slidev to use it.')
  return outcome
}))).pipe(Command.withDescription('Choose an Inalia talk and save the connection to .env'))

const telemetryStatus = Command.make('status', {}, () => Effect.gen(function* () {
  const terminal = yield* Terminal
  const preferences = yield* TelemetryPreferences
  const stored = yield* preferences.read()
  const override = yield* preferences.environmentOverride
  yield* terminal.info(`Stored telemetry: ${stored ? stored.enabled ? 'enabled' : 'disabled' : 'not configured'}`)
  yield* terminal.info(`Effective telemetry: ${override ?? stored?.enabled ? 'enabled' : 'disabled'}${override !== undefined ? ' (environment override)' : ''}`)
  yield* terminal.info(`Preference file: ${yield* preferences.configPath}`)
})).pipe(Command.withDescription('Show stored and effective telemetry preferences'))

const preferenceCommand = (command: 'enable' | 'disable' | 'reset', enabled: boolean | undefined) => Command.make(command, {}, () => Effect.gen(function* () {
  const terminal = yield* Terminal
  const preferences = yield* TelemetryPreferences
  yield* preferences.save(enabled)
  yield* terminal.success(enabled === undefined ? 'Telemetry preference cleared. You will be asked on the next interactive command.' : `Telemetry ${enabled ? 'enabled' : 'disabled'}.`)
  if ((yield* preferences.environmentOverride) !== undefined)
    yield* terminal.info('An environment override is active; it does not change the stored preference.')
})).pipe(Command.withDescription(`${command === 'reset' ? 'Forget' : command === 'enable' ? 'Enable' : 'Disable'} usage analytics and error reporting`))

export const cli = Command.make('inalia').pipe(Command.withSubcommands([
  Command.make('auth').pipe(Command.withDescription('Manage your Inalia sign-in'), Command.withSubcommands([authLogin, authLogout])),
  Command.make('talk').pipe(Command.withDescription('Manage the talk connected to your deck'), Command.withSubcommands([talkSelect])),
  Command.make('slidev').pipe(Command.withDescription('Set up the Inalia Slidev addon'), Command.withSubcommands([slidevSetup])),
  Command.make('telemetry').pipe(Command.withDescription('Manage optional usage analytics and error reporting'), Command.withSubcommands([
    telemetryStatus, preferenceCommand('enable', true), preferenceCommand('disable', false), preferenceCommand('reset', undefined),
  ])),
]))

export const run = (args: readonly string[]) => Command.runWith(cli, { version: packageJSON.version })(args).pipe(
  Effect.provide(CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] })),
  Effect.catchIf(error => ParserError.isCliError(error) && error._tag === 'ShowHelp' && error.errors.length === 0, () => Effect.void),
)
