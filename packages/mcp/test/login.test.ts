import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthError, StorageError } from '@aicialnote/storage'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  checkServerUrl,
  createTokenProvider,
  loginFilePath,
  readLogin,
  type SavedLogin,
  writeLogin,
} from '../src/cloud'
import { deviceCode, login } from '../src/login'

/**
 * Stands in for the AicialNote server's device sign-in (server/internal/auth/device.go): the same routes, the same
 * JSON, and the same check of the verifier against the challenge.
 */
function fakeBroker(
  options: {
    fail?: string
    providers?: string[]
    /** A server from before the device sign-in: none of the device routes exist. */
    old?: boolean
    /** The token route answers 503 this many times first, as during a restart. */
    down?: number
  } = {},
) {
  const grants = new Map<string, string>()
  const seen: { tokenCalls: string[] } = { tokenCalls: [] }
  let sessions = 0
  let down = options.down ?? 0
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
    }
    const body = async () => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      return JSON.parse(raw || '{}') as Record<string, string>
    }
    if (url.pathname === '/auth/providers')
      return json(
        200,
        (options.providers ?? ['google']).map((id) => ({ id, name: id })),
      )
    if (options.old && url.pathname.includes('/device')) return json(405, {})
    if (url.pathname === '/auth/google/login') {
      const port = url.searchParams.get('device_port')
      const result = options.fail ? `error=${options.fail}` : 'grant=G1'
      const answer = `${result}&state=${url.searchParams.get('device_state')}`
      grants.set('G1', url.searchParams.get('device_challenge') ?? '')
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/callback?${answer}` }).end()
      return
    }
    if (url.pathname === '/auth/device/session') {
      const { grant, verifier } = await body()
      const challenge = createHash('sha256')
        .update(verifier ?? '')
        .digest('base64url')
      if (grants.get(grant ?? '') !== challenge) return json(401, { error: 'verifier' })
      return json(200, { provider: 'google', session: 'S0', account: { email: 'linda@gmail.com', name: 'Linda' } })
    }
    if (url.pathname === '/auth/google/device-token') {
      const session = (req.headers.authorization ?? '').replace('Bearer ', '')
      seen.tokenCalls.push(session)
      if (session === 'revoked') return json(401, { error: 'signed_out' })
      if (down > 0) {
        down--
        return json(503, {})
      }
      sessions++
      return json(200, { accessToken: `AT${sessions}`, expiresAt: Date.now() + 3_600_000, session: `S${sessions}` })
    }
    json(404, {})
  })
  return new Promise<{ url: string; seen: typeof seen; close: () => void }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({ url: `http://127.0.0.1:${port}`, seen, close: () => server.close() })
    })
  })
}

/** What the browser does: follow the redirects from the sign-in page to the local listener. */
const browser = (url: string) => void fetch(url).catch(() => {})

let dir: string
let broker: Awaited<ReturnType<typeof fakeBroker>> | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aicialnote-login-'))
})
afterEach(async () => {
  broker?.close()
  broker = undefined
  await rm(dir, { recursive: true, force: true })
})

describe('login', () => {
  it('signs in through the browser and keeps only a sealed session', async () => {
    broker = await fakeBroker()
    const opened: string[] = []
    const saved = await login({
      server: broker.url,
      log: () => {},
      open: (url) => {
        opened.push(url)
        browser(url)
      },
    })
    expect(saved).toEqual({
      server: broker.url,
      provider: 'google',
      session: 'S0',
      account: { email: 'linda@gmail.com', name: 'Linda' },
    })
    // Only the challenge travels through the browser; the verifier is never in a URL.
    const target = new URL(opened[0]!)
    expect(target.pathname).toBe('/auth/google/login')
    expect(target.searchParams.get('device_challenge')).toMatch(/^[\w-]{43}$/)
    expect([...target.searchParams.keys()].sort()).toEqual(['device_challenge', 'device_port', 'device_state'])
  })

  it('ignores callbacks that are not the answer to its own request', async () => {
    broker = await fakeBroker()
    const saved = await login({
      server: broker.url,
      log: () => {},
      open: async (url) => {
        // Someone else reaches the listener first, with a grant of their own.
        const port = new URL(url).searchParams.get('device_port')
        const stray = await fetch(`http://127.0.0.1:${port}/callback?grant=THEIRS&state=guess`)
        expect(stray.status).toBe(400)
        browser(url)
      },
    })
    expect(saved.session).toBe('S0')
  })

  it('prints the same code the server shows', () => {
    // The same vector is pinned in server/internal/auth/device_test.go (TestDeviceCodeVector).
    expect(deviceCode('47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU')).toBe('EE3C-A946')
  })

  it('explains a cancelled or refused sign-in and saves nothing', async () => {
    broker = await fakeBroker({ fail: 'access_denied' })
    await expect(login({ server: broker.url, log: () => {}, open: browser })).rejects.toThrow(/cancelled/)
  })

  it('asks which drive when the server offers two, and gives up when nobody signs in', async () => {
    broker = await fakeBroker({ providers: ['google', 'microsoft'] })
    await expect(login({ server: broker.url, log: () => {}, open: browser })).rejects.toThrow(/login google/)
    await expect(
      login({ server: broker.url, provider: 'google', log: () => {}, open: () => {}, timeoutMs: 50 }),
    ).rejects.toThrow(/Nobody finished/)
  })

  it('stops before opening the browser when the server cannot sign in a program', async () => {
    broker = await fakeBroker({ old: true })
    const opened: string[] = []
    await expect(
      login({ server: broker.url, log: () => {}, open: (url) => void opened.push(url), timeoutMs: 2000 }),
    ).rejects.toThrow(/does not support signing in from this program/)
    expect(opened).toEqual([])
  })

  it('only talks to a server over https, or to one on this computer', () => {
    expect(checkServerUrl('https://aicialnotes.com/')).toBe('https://aicialnotes.com')
    expect(checkServerUrl('http://localhost:8080')).toBe('http://localhost:8080')
    expect(() => checkServerUrl('http://aicialnotes.com')).toThrow(/https/)
    expect(() => checkServerUrl('aicialnotes.com')).toThrow(/not a URL/)
  })
})

describe('saved sign-in', () => {
  const sample = (server: string, session = 'S0'): SavedLogin => ({
    server,
    provider: 'google',
    session,
    account: { email: 'linda@gmail.com', name: 'Linda' },
  })

  it('is stored for the owner only and read back as written', async () => {
    const file = loginFilePath({ AICIALNOTE_CONFIG_DIR: join(dir, 'cfg') }, dir)
    expect(await readLogin(file)).toBeNull()
    await writeLogin(file, sample('https://aicialnotes.com'))
    expect(await readLogin(file)).toEqual(sample('https://aicialnotes.com'))
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o077).toBe(0)
    expect(loginFilePath({}, dir)).toBe(join(dir, '.aicialnote', 'mcp-login.json'))
  })

  it('renews the session on every refresh and reuses a token that is still valid', async () => {
    broker = await fakeBroker()
    const file = join(dir, 'mcp-login.json')
    await writeLogin(file, sample(broker.url))
    const token = createTokenProvider(file, sample(broker.url))

    expect(await token()).toBe('AT1')
    expect(await token()).toBe('AT1')
    expect((await readLogin(file))?.session).toBe('S1')
    // A forced refresh must present the renewed session, not the one this process started with.
    expect(await token(true)).toBe('AT2')
    expect(broker.seen.tokenCalls).toEqual(['S0', 'S1'])
    expect((await readLogin(file))?.session).toBe('S2')
  })

  it.runIf(process.platform === 'win32')(
    'is encrypted for this Windows account, so a copy of the file is useless elsewhere',
    async () => {
      const file = join(dir, 'mcp-login.json')
      const secret = 'sealed-session-that-must-not-appear-on-disk'
      expect(await writeLogin(file, sample('https://aicialnotes.com', secret))).toBe('encrypted')
      const onDisk = await readFile(file, 'utf8')
      expect(onDisk).not.toContain(secret)
      expect(JSON.parse(onDisk).protected.scheme).toBe('dpapi')
      expect((await readLogin(file))?.session).toBe(secret)

      // What another computer or another user sees: no way to decrypt, so no sign-in.
      expect(await readLogin(file, null)).toBeNull()
      const stranger = {
        scheme: 'dpapi',
        protect: async () => '',
        unprotect: () => Promise.reject(new Error('no key')),
      }
      expect(await readLogin(file, stranger)).toBeNull()
      // A blob that was tampered with is rejected by the system itself.
      const tampered = JSON.parse(onDisk)
      tampered.protected.data = `${tampered.protected.data.slice(0, -8)}AAAAAAA=`
      await writeFile(file, JSON.stringify(tampered))
      expect(await readLogin(file)).toBeNull()
    },
    30_000,
  )

  it('falls back to an owner-only file where the system offers no encryption', async () => {
    const file = join(dir, 'mcp-login.json')
    expect(await writeLogin(file, sample('https://aicialnotes.com'), null)).toBe('plain')
    expect(await readLogin(file, null)).toEqual(sample('https://aicialnotes.com'))
  })

  it('rides out a server restart, and reports it only when the server stays down', async () => {
    broker = await fakeBroker({ down: 2 })
    const file = join(dir, 'mcp-login.json')
    await writeLogin(file, sample(broker.url))
    expect(await createTokenProvider(file, sample(broker.url))()).toBe('AT1')
    broker.close()

    broker = await fakeBroker({ down: 10 })
    await writeLogin(file, sample(broker.url))
    const failed = await createTokenProvider(file, sample(broker.url))().catch((err: unknown) => err)
    expect(failed).toBeInstanceOf(StorageError)
    expect(failed).not.toBeInstanceOf(AuthError)
    expect(broker.seen.tokenCalls).toHaveLength(4)
  }, 15_000)

  it('reports a withdrawn sign-in as such', async () => {
    broker = await fakeBroker()
    const file = join(dir, 'mcp-login.json')
    await writeLogin(file, sample(broker.url, 'revoked'))
    await expect(createTokenProvider(file, sample(broker.url, 'revoked'))()).rejects.toBeInstanceOf(AuthError)
  })
})
