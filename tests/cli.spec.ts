import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import packageJSON from '../package.json' with { type: 'json' }

const exec = promisify(execFile)
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = join(root, 'dist/index.mjs')
let directory: string
let env: NodeJS.ProcessEnv

beforeAll(async () => {
  await exec(process.execPath, [join(root, 'node_modules/tsdown/dist/run.mjs')], {
    cwd: root,
    env: { ...process.env, INALIA_POSTHOG_API_KEY: '', INALIA_SENTRY_DSN: '' },
    timeout: 30000,
  })
}, 30000)
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'inalia-cli-'))
  env = { ...process.env, XDG_CONFIG_HOME: join(directory, 'config'), DO_NOT_TRACK: '1', VITE_INALIA_API_KEY: '', INALIA_ENDPOINT: 'https://inalia.example', INALIA_OAUTH_ENDPOINT: 'https://oauth.example' }
})
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

const cli = async (...args: string[]) => {
  try {
    const result = await exec(process.execPath, [entry, ...args], { cwd: directory, env, timeout: 10000 })
    return { ...result, code: 0 }
  }
  catch (error) {
    const failure = error as Error & { code: number, stdout: string, stderr: string }
    if (typeof failure.code !== 'number')
      throw error
    return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr }
  }
}

describe('built CLI', () => {
  it.each([[], ['--help'], ['auth'], ['auth', '--help'], ['talk', 'select', '--help'], ['slidev'], ['telemetry']])('shows help and succeeds without side effects: %j', async (...args) => {
    const result = await cli(...args)
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('USAGE')
    expect(await readdir(directory)).toEqual([])
  })

  it('prints the packaged version', async () => {
    const result = await cli('--version')
    expect(result.code).toBe(0)
    expect(result.stdout).toContain(packageJSON.version)
  })

  it.each([['login'], ['setup'], ['auth', 'login', '--unknown'], ['slidev', 'setup', '--endpoint', 'https://other.example']])('rejects invalid commands and flags: %j', async (...args) => {
    const result = await cli(...args)
    expect(result.code).toBe(1)
    expect(result.stdout + result.stderr).toMatch(/Unknown|Unrecognized|Unexpected/i)
    expect(await readdir(directory)).toEqual([])
  })

  it('reports application errors with exit code 1 rather than a fiber trace', async () => {
    const result = await cli('slidev', 'setup')
    expect(result.code).toBe(1)
    expect(result.stdout + result.stderr).toContain('slides.md not found')
    expect(result.stdout + result.stderr).not.toContain('FiberFailure')
  })

  it('persists and resets preferences through the built command', async () => {
    expect((await cli('telemetry', 'enable')).code).toBe(0)
    const path = join(env.XDG_CONFIG_HOME!, 'inalia/config.json')
    expect(JSON.parse(await readFile(path, 'utf8')).telemetry.enabled).toBe(true)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    const status = await cli('telemetry', 'status')
    expect(status.stdout).toContain('Stored telemetry: enabled')
    expect(status.stdout).toContain('Effective telemetry: disabled (environment override)')
    expect((await cli('telemetry', 'reset')).code).toBe(0)
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({})
  })

  it('serializes refresh-token rotation across separate CLI processes', async () => {
    let refreshes = 0
    const server = createServer((request, response) => {
      response.setHeader('Content-Type', 'application/json')
      if (request.url === '/token') {
        refreshes++
        request.resume()
        // Force both processes to overlap while the credential lock is held.
        setTimeout(() => response.end(JSON.stringify({ access_token: 'new-access', refresh_token: 'rotated', token_type: 'Bearer', expires_in: 3600, scope: 'slidev:read' })), 100)
      }
      else if (request.headers.authorization !== 'Bearer new-access') {
        response.writeHead(401).end('{}')
      }
      else {
        response.end(JSON.stringify({ data: request.url?.endsWith('/me') ? { username: 'owner' } : [] }))
      }
    })
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (!address || typeof address === 'string')
        throw new Error('Missing local server address')
      const endpoint = `http://127.0.0.1:${address.port}`
      env.INALIA_ENDPOINT = endpoint
      env.INALIA_OAUTH_ENDPOINT = endpoint
      const key = createHash('sha256').update(endpoint).digest('hex')
      const path = join(env.XDG_CONFIG_HOME!, 'inalia/slidev', `${key}.json`)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, JSON.stringify({ endpoint, client_id: 'client', token_endpoint: `${endpoint}/token`, access_token: 'expired', refresh_token: 'old', expires_at: 0, scopes: ['slidev:read'] }), { mode: 0o600 })
      const results = await Promise.all([cli('talk', 'select'), cli('talk', 'select')])
      expect(results.map(result => result.code)).toEqual([0, 0])
      for (const result of results)
        expect(result.stdout).toContain('No talks found')
      expect(refreshes).toBe(1)
      expect(JSON.parse(await readFile(path, 'utf8')).refresh_token).toBe('rotated')
      await expect(stat(`${path}.lock`)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(stat(join(directory, '.env'))).rejects.toMatchObject({ code: 'ENOENT' })
    }
    finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('handles SIGTERM during browser login and closes its callback server', async () => {
    const server = createServer((request, response) => {
      const address = server.address()
      if (!address || typeof address === 'string')
        throw new Error('Missing local server address')
      const endpoint = `http://127.0.0.1:${address.port}`
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(request.url?.endsWith('/register')
        ? { client_id: 'client', token_endpoint_auth_method: 'none' }
        : { issuer: endpoint, authorization_endpoint: `${endpoint}/authorize`, token_endpoint: `${endpoint}/token`, registration_endpoint: `${endpoint}/register`, code_challenge_methods_supported: ['S256'] }))
      request.resume()
    })
    let child: ReturnType<typeof spawn> | undefined
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (!address || typeof address === 'string')
        throw new Error('Missing local server address')
      const origin = `http://127.0.0.1:${address.port}`
      child = spawn(process.execPath, [entry, 'auth', 'login', '--no-open'], { cwd: directory, env: { ...env, INALIA_ENDPOINT: origin, INALIA_OAUTH_ENDPOINT: origin }, stdio: ['ignore', 'pipe', 'pipe'] })
      const exit = new Promise<number | null>((resolve, reject) => {
        child!.once('error', reject)
        child!.once('exit', resolve)
      })
      const url = await new Promise<URL>((resolve, reject) => {
        let output = ''
        const timer = setTimeout(() => reject(new Error(`Login URL not printed: ${output}`)), 5000)
        child!.stdout!.on('data', chunk => {
          output += chunk.toString()
          const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/authorize\?[^\s]+/)
          if (match) {
            clearTimeout(timer)
            resolve(new URL(match[0]))
          }
        })
        child!.once('exit', () => { clearTimeout(timer); reject(new Error(`Login exited before URL: ${output}`)) })
      })
      const callback = url.searchParams.get('redirect_uri')!
      expect((await fetch(callback)).status).toBe(400)
      child.kill('SIGTERM')
      expect(await exit).not.toBe(0)
      await expect(fetch(callback)).rejects.toThrow()
    }
    finally {
      child?.kill('SIGKILL')
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
