import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: { index: './src/index.ts' },
  outDir: './dist',
  platform: 'node',
  format: 'esm',
  outExtensions: () => ({ js: '.mjs' }),
  dts: false,
  clean: true,
  sourcemap: 'hidden',
  outputOptions: { sourcemapExcludeSources: true },
  define: {
    __INALIA_TELEMETRY__: JSON.stringify({
      posthogApiKey: process.env.INALIA_POSTHOG_API_KEY || '',
      posthogHost: process.env.INALIA_POSTHOG_HOST || 'https://eu.i.posthog.com',
      sentryDsn: process.env.INALIA_SENTRY_DSN || '',
    }),
  },
})
