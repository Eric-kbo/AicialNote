import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  AuthError,
  GoogleDriveAdapter,
  OneDriveAdapter,
  type StorageAdapter,
  StorageError,
  type TokenProvider,
} from '@aicialnote/storage'
import { osProtector, type Protector } from './protect'

export type CloudProvider = 'google' | 'microsoft'

export const PROVIDER_NAMES: Record<CloudProvider, string> = { google: 'Google Drive', microsoft: 'OneDrive' }

/**
 * What `aicialnote-mcp login` leaves on this computer. `session` is the refresh token sealed by the AicialNote
 * server: it cannot be read here, and it only works through that server, which turns it into short-lived access
 * tokens for the AicialNote folder of the drive and nothing else.
 */
export interface SavedLogin {
  server: string
  provider: CloudProvider
  session: string
  account: { email: string; name: string }
}

export function loginFilePath(env: NodeJS.ProcessEnv, home: string) {
  return join(env.AICIALNOTE_CONFIG_DIR?.trim() || join(home, '.aicialnote'), 'mcp-login.json')
}

/** The file as stored: the session either in the clear (`session`) or encrypted by the system (`protected`). */
interface StoredLogin {
  server: string
  provider: CloudProvider
  account: SavedLogin['account']
  session?: string
  protected?: { scheme: string; data: string }
}

/**
 * Returns null when there is no usable sign-in, which includes a file that was copied here from another computer
 * or another user: its protected session cannot be decrypted, and the user simply signs in again.
 */
export async function readLogin(file: string, protector: Protector | null = osProtector()): Promise<SavedLogin | null> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return null
  }
  try {
    const v = JSON.parse(text) as Partial<StoredLogin>
    if (typeof v.server !== 'string' || (v.provider !== 'google' && v.provider !== 'microsoft')) return null
    let session = typeof v.session === 'string' ? v.session : ''
    if (v.protected) {
      if (!protector || protector.scheme !== v.protected.scheme) return null
      session = await protector.unprotect(String(v.protected.data))
    }
    if (!session) return null
    return {
      server: v.server,
      provider: v.provider,
      session,
      account: { email: String(v.account?.email ?? ''), name: String(v.account?.name ?? '') },
    }
  } catch {
    return null
  }
}

/**
 * Owner-only, and written atomically: a half-written file would mean signing in again. Where the system can
 * encrypt for this user alone (see protect.ts), the session is stored that way. Returns how it was stored.
 */
export async function writeLogin(
  file: string,
  login: SavedLogin,
  protector: Protector | null = osProtector(),
): Promise<'encrypted' | 'plain'> {
  const stored: StoredLogin = { server: login.server, provider: login.provider, account: login.account }
  try {
    if (!protector) throw new Error('no protector')
    stored.protected = { scheme: protector.scheme, data: await protector.protect(login.session) }
  } catch {
    stored.session = login.session
  }
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temp, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 })
  try {
    await rename(temp, file)
  } catch (err) {
    await rm(temp, { force: true })
    throw err
  }
  // No effect on Windows, where the user profile's own permissions apply.
  await chmod(file, 0o600).catch(() => {})
  return stored.protected ? 'encrypted' : 'plain'
}

export async function removeLogin(file: string) {
  await rm(file, { force: true })
}

/** Sessions must not travel in the clear. Plain http is accepted for a server on this computer only. */
export function checkServerUrl(input: string): string {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new Error(`"${input}" is not a URL. Example: https://aicialnotes.com`)
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error(`The AicialNote server must be reached over https: ${input}`)
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

const TOKEN_ATTEMPTS = 4
const TOKEN_TIMEOUT_MS = 20_000
/** 0.5 s, 1.5 s, 3 s: about five seconds in all, longer than the server takes to restart. */
const retryDelay = (attempt: number) => [500, 1500, 3000][attempt - 1] ?? 3000
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface TokenResponse {
  accessToken: string
  expiresAt: number
  session?: string
}

/**
 * Access tokens for the cloud adapters, from the session `login` saved. Every refresh returns a renewed session
 * (Microsoft rotates refresh tokens), which is written back before the access token is used. The file is read
 * again before each refresh, because another assistant's copy of this server may have renewed it since.
 */
export function createTokenProvider(file: string, initial: SavedLogin): TokenProvider {
  let current: TokenResponse | null = null
  let inflight: Promise<TokenResponse> | null = null

  const refresh = async (): Promise<TokenResponse> => {
    const login = (await readLogin(file)) ?? initial
    // The server restarts on every deploy, and a network can drop for a moment. Neither should fail the
    // assistant's tool call, so a failure to get an answer is retried a few times before it is reported.
    for (let attempt = 1; ; attempt++) {
      const last = attempt >= TOKEN_ATTEMPTS
      let res: Response
      let body: TokenResponse
      try {
        res = await fetch(`${login.server}/auth/${login.provider}/device-token`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${login.session}` },
          signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
        })
        if (res.status === 401) throw new AuthError()
        if (res.status === 429 || res.status >= 500) {
          if (last) throw new StorageError(`Token request failed (${res.status})`, res.status)
          await sleep(retryDelay(attempt))
          continue
        }
        if (!res.ok) throw new StorageError(`Token request failed (${res.status})`, res.status)
        body = (await res.json()) as TokenResponse
      } catch (err) {
        if (err instanceof StorageError) throw err
        if (last) throw new StorageError('Cannot reach the AicialNote server', 0, { cause: err })
        await sleep(retryDelay(attempt))
        continue
      }
      if (body.session && body.session !== login.session) await writeLogin(file, { ...login, session: body.session })
      return body
    }
  }

  return async (force = false) => {
    if (!force && current && current.expiresAt - 90_000 > Date.now()) return current.accessToken
    inflight ??= refresh().finally(() => {
      inflight = null
    })
    current = await inflight
    return current.accessToken
  }
}

/** The same adapters the web app uses, so the vault is read and written through the provider's own API. */
export function cloudStorage(file: string, login: SavedLogin): StorageAdapter {
  const token = createTokenProvider(file, login)
  return login.provider === 'google' ? new GoogleDriveAdapter(token) : new OneDriveAdapter(token)
}
