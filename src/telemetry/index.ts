import type { Command, EventProperties, Outcome, Stage } from './events'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import packageJSON from '../../package.json' with { type: 'json' }
import { errorCategory } from '../errors'
import { destinations } from './destinations'
import { consent } from './preferences'

export interface Telemetry {
  stage: (value: Stage) => void
  finish: (outcome: Outcome, error?: unknown) => Promise<void>
}

const disabled: Telemetry = { stage() {}, async finish() {} }

export async function startTelemetry(command: Command): Promise<Telemetry> {
  try {
    const settings = destinations()
    if (!settings.posthogApiKey && !settings.sentryDsn)
      return disabled
    const preference = await consent()
    if (!preference.enabled || !preference.installationId)
      return disabled
    const { createProviders } = await import('./providers')
    const providers = await createProviders(settings, `cli:${preference.installationId}`, command)
    const started = performance.now()
    const common: EventProperties = {
      source: 'cli',
      cli_version: packageJSON.version,
      node_version: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      command,
      invocation_id: randomUUID(),
    }
    let stage: Stage = 'command'
    let finished = false
    providers.capture('cli_command_started', common)
    return {
      stage(value) {
        stage = value
      },
      async finish(outcome, error) {
        if (finished)
          return
        finished = true
        try {
          const category = error === undefined ? undefined : errorCategory(error)
          providers.capture('cli_command_finished', {
            ...common,
            outcome,
            duration_ms: Math.round(performance.now() - started),
            stage,
            ...(category ? { error_category: category } : outcome === 'partial' ? { error_category: 'dependency' } : {}),
          })
          if (category === 'unexpected')
            providers.report(error, stage)
        }
        catch {}
        finally {
          await providers.close().catch(() => {})
        }
      },
    }
  }
  catch {
    // Optional telemetry must never prevent a CLI command from running.
    return disabled
  }
}
