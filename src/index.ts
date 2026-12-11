#!/usr/bin/env node

import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Cause, Effect } from 'effect'
import { CliError as ParserError } from 'effect/cli'
import { AppLive } from './app'
import { run } from './commands'
import { Terminal } from './services'

const program = run(process.argv.slice(2)).pipe(
  Effect.tapCause((cause) => {
    if (Cause.hasInterruptsOnly(cause))
      return Effect.void
    const error = Cause.squash(cause)
    // Effect CLI already renders parser errors and their relevant help.
    if (ParserError.isCliError(error))
      return Effect.void
    return Terminal.use(terminal => terminal.error(error instanceof Error ? error.message : String(error)))
  }),
  Effect.provide(AppLive),
  Effect.provide(NodeServices.layer),
)

NodeRuntime.runMain(program, { disableErrorReporting: true })
