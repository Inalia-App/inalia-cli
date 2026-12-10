# CLI telemetry setup

The CLI sends optional usage events directly to PostHog and unexpected command errors directly to Sentry. One user-wide opt-in controls both. SDKs are loaded only after consent. Unconfigured builds do not prompt or send telemetry.

## Ingestion settings

Set these public values when building a distributed CLI:

| Variable | Value |
| --- | --- |
| `INALIA_POSTHOG_API_KEY` | Inalia's public PostHog project token (`phc_…`), not a personal API key |
| `INALIA_POSTHOG_HOST` | Direct ingestion origin; defaults to `https://eu.i.posthog.com` |
| `INALIA_SENTRY_DSN` | Public DSN of the dedicated Node.js CLI project |

`pnpm build` embeds these three values in the package. Shell variables with the same names override the embedded values at runtime; an empty key or DSN disables that destination. Only HTTPS destinations are accepted. They are independent of `INALIA_ENDPOINT` and never use the Inalia API proxy. No management token is embedded.

Use the existing Inalia PostHog project, with `source = cli`, and a separate CLI project in the existing Sentry organization. Verify the PostHog project and ingestion region and the Sentry project/DSN through their MCP tools before setting release values. Do not send synthetic production events to populate charts.

## Publishing

Configure these GitHub repository variables:

- `INALIA_POSTHOG_API_KEY`
- `INALIA_POSTHOG_HOST` (optional)
- `INALIA_SENTRY_DSN`
- `SENTRY_ORG`
- `SENTRY_PROJECT`

Store a source-map upload token in the `SENTRY_AUTH_TOKEN` repository secret. It is available only to the upload step, not the build. Publishing requires both ingestion settings and the source-map upload configuration.

The release workflow builds once, injects debug IDs, uploads source maps for `inalia@<package version>`, and publishes those same JavaScript artifacts without rebuilding. Maps omit embedded source contents and are excluded from the npm package. Ordinary local/CI builds need no service credentials.

## PostHog dashboard

`posthog-cli-dashboard.json` is the native-query template for **Inalia — CLI**. It contains six tiles: observed installation IDs, delivered command completions, command usage, outcomes, failed/partial stages, and median command duration. All queries filter on `source = cli` and use finished events rather than inferring success from a command starting.

Provision it only in the existing Inalia project. Validate the queries through MCP before saving the dashboard, then record its URL in the pull request. Empty charts before an opted-in release are expected.

## Consent and payloads

Users manage consent with `inalia telemetry enable`, `disable`, `status`, and `reset`. Preferences live in `$XDG_CONFIG_HOME/inalia/config.json` (default `~/.config/inalia/config.json`), separately from OAuth credentials. Disabled/reset preferences do not retain the installation identifier. Unset preferences prompt only in an interactive terminal outside CI. An interrupted prompt leaves the preference unset; unreadable or unsavable preferences disable collection for that invocation.

`INALIA_TELEMETRY=0|1` overrides consent without changing the saved preference. `DO_NOT_TRACK=1` always disables it. An environment-only opt-in uses a temporary identifier if there is no saved opt-in. Help, version, invalid commands/options, and telemetry-management commands do not initialize telemetry.

PostHog receives `cli_command_started` and `cli_command_finished`. Both include `source`, `cli_version`, `node_version`, `platform`, `arch`, `command`, and a random `invocation_id`. Finished events add `outcome`, `duration_ms`, and `stage`, plus an optional `error_category`. Outcomes are `success`, `partial`, `cancelled`, `skipped`, or `failed`. The installation distinct ID is `cli:<random UUID>`; it is not linked to an account. Person profiles and GeoIP enrichment are disabled. Automatic exception capture, feature-flag evaluation, and tracing are not used.

Sentry receives unexpected errors with a generic message, a known built-in error type where available, CLI version, command/stage, platform/runtime information, and stack locations limited to the packaged CLI and Node internals. Original error messages, local paths, source context, credentials, arguments, console/network breadcrumbs, user data, and project contents are excluded. Expected authentication, connection, configuration, and common filesystem failures are not reported to Sentry. Performance tracing, profiling, and log capture are not enabled.

Delivery uses memory-only queues, no request retries, and a shared one-second shutdown budget. Failed delivery does not affect command results. The CLI preference does not change Inalia's existing server-side activity statistics.
