#!/usr/bin/env node

import type { Telemetry } from './telemetry'
import type { Command, Outcome } from './telemetry/types'
import { access, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import * as p from '@clack/prompts'
import { cac } from 'cac'
import { addDependency } from 'nypm'
import packageJSON from '../package.json' with { type: 'json' }
import { cliEndpoint, connect, connectionEnv } from './connection'
import { mergeInaliaEnv } from './env'
import { CliError } from './errors'
import { addInaliaAddon } from './frontmatter'
import { login, logout } from './oauth/client'
import { fetchUsername, listTalks } from './talks'
import { startTelemetry } from './telemetry'
import { configPath, environmentOverride, readPreference, savePreference } from './telemetry/preferences'

const cli = cac('inalia')
const authCli = cac('inalia auth')
const talkCli = cac('inalia talk')
const slidevCli = cac('inalia slidev')
const telemetryCli = cac('inalia telemetry')

async function readEnvFile(): Promise<string> {
  try {
    return await readFile(resolve(process.cwd(), '.env'), 'utf8')
  }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error
    return ''
  }
}

async function selectTalk(telemetry: Telemetry): Promise<Outcome> {
  const content = await readEnvFile()
  telemetry.stage('authentication')
  const connection = await connect(content, p.log.info)
  await telemetry.identify(connection)
  const { endpoint, token, auth } = connection
  telemetry.stage('talk_list')
  const username = await fetchUsername(endpoint, token, auth)
  const talks = await listTalks(endpoint, username, token, auth)
  if (!talks.length) {
    p.log.warn('No talks found. Create a talk in Inalia, then run this command again.')
    return 'skipped'
  }
  telemetry.stage('talk_selection')
  const talkNumber = await p.select({
    message: 'Choose a talk:',
    options: talks.map(talk => ({
      value: String(talk.number),
      label: `${talk.title} (#${talk.number})`,
      hint: talk.scheduled_at,
    })),
  })
  if (p.isCancel(talkNumber)) {
    p.cancel('Selection cancelled. No deck files changed.')
    return 'cancelled'
  }
  telemetry.stage('config_write')
  const envContent = mergeInaliaEnv(content, connectionEnv(connection, talkNumber))
  await writeFile(resolve(process.cwd(), '.env'), envContent, { encoding: 'utf8', mode: 0o600 })
  return 'success'
}

async function updateSlidesFile(): Promise<void> {
  const slidesPath = resolve(process.cwd(), 'slides.md')
  const content = await readFile(slidesPath, 'utf8')
  await writeFile(slidesPath, addInaliaAddon(content), 'utf8')
}

function reportError(error: unknown): void {
  p.log.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}

async function runCommand(command: Command, action: (telemetry: Telemetry) => Promise<Outcome | void>): Promise<void> {
  const telemetry = await startTelemetry(command)
  let outcome: Outcome = 'success'
  let failure: unknown
  try {
    outcome = await action(telemetry) || 'success'
  }
  catch (error) {
    outcome = 'failed'
    failure = error
    reportError(error)
  }
  finally {
    await telemetry.finish(outcome, failure)
  }
}

authCli
  .command('login', 'Sign in to Inalia (credentials stay outside the deck)')
  .option('--no-open', 'Print the login URL without opening a browser')
  .option('--read-only', 'Request live read access without permission to start talks')
  .action(options => runCommand('auth login', async (telemetry) => {
    telemetry.stage('authentication')
    await login({ endpoint: cliEndpoint(), open: options.open, readOnly: options.readOnly, onUrl: p.log.info })
    await telemetry.identify()
    p.log.success('Signed in. Run npx inalia talk select to connect your deck.')
  }))

authCli
  .command('logout', 'Revoke the current authorization and remove local credentials')
  .action(() => runCommand('auth logout', async (telemetry) => {
    telemetry.stage('authentication')
    await telemetry.identify()
    await logout(cliEndpoint())
    p.log.success('Signed out of Inalia.')
  }))

slidevCli
  .command('setup', 'Install and configure Inalia for your presentation')
  .action(() => runCommand('slidev setup', async (telemetry) => {
    p.intro('🎯 Welcome to Slidev Addon Inalia Setup!')
    try {
      await access(resolve(process.cwd(), 'slides.md'))
    }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
        throw new CliError('slides.md not found in current directory. Please run this command in your Slidev project directory.', 'configuration')
      throw error
    }
    const selection = await selectTalk(telemetry)
    if (selection !== 'success')
      return selection

    const s = p.spinner()
    s.start('📦 Installing slidev-addon-inalia...')
    telemetry.stage('dependency_install')
    let installSuccess = true
    try {
      await addDependency('slidev-addon-inalia', { silent: true })
    }
    catch {
      installSuccess = false
    }
    try {
      telemetry.stage('slides_write')
      s.message('📝 Updating slides.md...')
      await updateSlidesFile()
      s.stop('✅ Setup tasks completed!')
    }
    catch (error) {
      s.stop('Setup failed.')
      throw error
    }
    if (installSuccess)
      p.log.success('Setup complete! Run your usual Slidev development command to start presenting.')
    else
      p.log.warn('Setup partially complete. Install the package manually: npm install slidev-addon-inalia')
    p.outro('🚀 Happy presenting with Inalia!')
    if (!installSuccess) {
      telemetry.stage('dependency_install')
      return 'partial'
    }
  }))

talkCli
  .command('select', 'Choose an Inalia talk and save the connection to .env')
  .action(() => runCommand('talk select', async (telemetry) => {
    p.intro('🎤 Select your Inalia talk')
    const outcome = await selectTalk(telemetry)
    if (outcome === 'success')
      p.outro('Talk saved to .env. Restart Slidev to use it.')
    return outcome
  }))

telemetryCli.command('status', 'Show stored and effective telemetry preferences').action(async () => {
  const stored = await readPreference()
  const override = environmentOverride()
  p.log.info(`Stored telemetry: ${stored ? stored.enabled ? 'enabled' : 'disabled' : 'not configured'}`)
  p.log.info(`Effective telemetry: ${override ?? stored?.enabled ? 'enabled' : 'disabled'}${override !== undefined ? ' (environment override)' : ''}`)
  p.log.info(`Preference file: ${configPath()}`)
})

for (const [command, enabled] of [['enable', true], ['disable', false], ['reset', undefined]] as const) {
  telemetryCli.command(command, `${command === 'reset' ? 'Forget' : command === 'enable' ? 'Enable' : 'Disable'} usage analytics and error reporting`).action(async () => {
    await savePreference(enabled)
    p.log.success(enabled === undefined ? 'Telemetry preference cleared. You will be asked on the next interactive command.' : `Telemetry ${enabled ? 'enabled' : 'disabled'}.`)
    if (environmentOverride() !== undefined)
      p.log.info('An environment override is active; it does not change the stored preference.')
  })
}

cli.command('auth', 'Manage your Inalia sign-in').action(() => authCli.outputHelp())
cli.command('talk', 'Manage the talk connected to your deck').action(() => talkCli.outputHelp())
cli.command('slidev', 'Set up the Inalia Slidev addon').action(() => slidevCli.outputHelp())
cli.command('telemetry', 'Manage optional usage analytics and error reporting').action(() => telemetryCli.outputHelp())

for (const parser of [cli, authCli, talkCli, slidevCli, telemetryCli]) {
  parser.help()
  parser.version(packageJSON.version)
}

const group = process.argv[2]
const parser = group === 'auth' ? authCli : group === 'talk' ? talkCli : group === 'slidev' ? slidevCli : group === 'telemetry' ? telemetryCli : cli
const argv = parser === cli ? process.argv : [...process.argv.slice(0, 2), ...process.argv.slice(3)]
try {
  const { args, options } = parser.parse(argv, { run: false })
  if (!parser.matchedCommand && !options.help && !options.version) {
    if (args.length)
      throw new Error(`Unknown command: ${args.join(' ')}. Run with --help to see available commands.`)
    parser.outputHelp()
  }
  else {
    await parser.runMatchedCommand()
  }
}
catch (error) {
  reportError(error)
}
