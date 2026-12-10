import { randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import * as p from '@clack/prompts'

export interface Preference {
  enabled: boolean
  installationId?: string
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function configPath(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'inalia', 'config.json')
}

async function readConfig(): Promise<Record<string, unknown>> {
  try {
    const config: unknown = JSON.parse(await readFile(configPath(), 'utf8'))
    if (!config || typeof config !== 'object' || Array.isArray(config))
      throw new Error('Invalid Inalia configuration.')
    return config as Record<string, unknown>
  }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return {}
    throw error
  }
}

function preference(config: Record<string, unknown>): Preference | undefined {
  if (!Object.hasOwn(config, 'telemetry'))
    return undefined
  const value = config.telemetry as Partial<Preference> | null
  if (!value || typeof value !== 'object' || typeof value.enabled !== 'boolean'
    || (value.enabled && (typeof value.installationId !== 'string' || !uuid.test(value.installationId)))) {
    throw new Error('Invalid Inalia telemetry preference.')
  }
  return value.enabled ? { enabled: true, installationId: value.installationId } : { enabled: false }
}

export async function readPreference(): Promise<Preference | undefined> {
  return preference(await readConfig())
}

export async function savePreference(enabled: boolean | undefined): Promise<Preference | undefined> {
  const config = await readConfig()
  let value: Preference | undefined
  if (enabled === undefined) {
    delete config.telemetry
  }
  else {
    let previous: Preference | undefined
    try {
      previous = preference(config)
    }
    catch {}
    value = enabled ? { enabled: true, installationId: previous?.installationId || randomUUID() } : { enabled: false }
    config.telemetry = value
  }
  const path = configPath()
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await chmod(dirname(path), 0o700)
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
    await chmod(path, 0o600)
  }
  finally {
    await rm(temporary, { force: true })
  }
  return value
}

export function environmentOverride(): boolean | undefined {
  if (process.env.DO_NOT_TRACK === '1')
    return false
  const value = process.env.INALIA_TELEMETRY
  if (value !== undefined)
    return value === '1'
  return undefined
}

export async function consent(interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI)): Promise<Preference> {
  const override = environmentOverride()
  if (override === false)
    return { enabled: false }
  try {
    const stored = await readPreference()
    if (override === true)
      return { enabled: true, installationId: stored?.installationId || randomUUID() }
    if (stored)
      return stored
    if (!interactive)
      return { enabled: false }
    const choice = await p.confirm({
      message: 'Help improve Inalia by sending usage statistics to PostHog and unexpected error reports to Sentry? Presentation content and credentials are excluded.',
      initialValue: false,
    })
    if (p.isCancel(choice))
      return { enabled: false }
    return await savePreference(choice) || { enabled: false }
  }
  catch {
    // Telemetry must fail closed if consent cannot be read or saved.
    return { enabled: false }
  }
}
