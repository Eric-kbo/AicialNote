import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type CloudProvider, PROVIDER_NAMES, type SavedLogin } from './cloud'

export interface LoginOptions {
  /** Origin of the AicialNote server, already checked by `checkServerUrl`. */
  server: string
  provider?: CloudProvider
  /** Opens the sign-in page. Replaced in tests. */
  open?: (url: string) => void
  log: (line: string) => void
  timeoutMs?: number
}

const REQUEST_TIMEOUT_MS = 20_000

/** Failure codes the server puts on the callback, in words. */
const REASONS: Record<string, string> = {
  access_denied: 'The sign-in was cancelled.',
  missing_scope: 'File access was not granted. Sign in again and leave the file permission ticked.',
  no_refresh_token: 'The provider did not grant long-term access. Sign in again.',
  expired: 'The sign-in took too long. Try again.',
}

/**
 * Signs this computer in to the user's drive through the AicialNote server, the same way the web app does, except
 * that the result comes back to a listener on 127.0.0.1 instead of a cookie (see server/internal/auth/device.go).
 *
 * The verifier made here never leaves this process until the final exchange, so the grant that passes through the
 * browser is useless to anything that merely sees the redirect.
 */
export async function login(options: LoginOptions): Promise<SavedLogin> {
  const { server, log } = options
  const provider = options.provider ?? (await onlyProvider(server))
  await checkDeviceSupport(server)
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  // Echoed by the server on the callback, so anything else that reaches the listener is ignored.
  const state = randomBytes(24).toString('base64url')

  const grant = await new Promise<string>((resolve, reject) => {
    const http = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method !== 'GET' || url.pathname !== '/callback') {
        res.writeHead(404).end()
        return
      }
      if (url.searchParams.get('state') !== state) {
        // Not the answer to this request: a port scan, a stale tab, another page. Keep waiting for the real one.
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Not the sign-in this program is waiting for.')
        return
      }
      const error = url.searchParams.get('error')
      const value = url.searchParams.get('grant')
      const ok = !error && Boolean(value)
      res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(page(ok))
      finish()
      if (ok) resolve(value!)
      else reject(new Error(REASONS[error ?? ''] ?? `The sign-in failed (${error ?? 'no grant'}).`))
    })
    const timer = setTimeout(
      () => {
        finish()
        reject(new Error('Nobody finished the sign-in in the browser. Run the command again.'))
      },
      options.timeoutMs ?? 5 * 60_000,
    )
    const finish = () => {
      clearTimeout(timer)
      http.close()
      http.closeAllConnections()
    }
    http.on('error', (err) => {
      finish()
      reject(err)
    })
    // Loopback only: nothing outside this computer can reach the listener.
    http.listen(0, '127.0.0.1', () => {
      const { port } = http.address() as AddressInfo
      const query = `device_port=${port}&device_challenge=${challenge}&device_state=${state}`
      const target = `${server}/auth/${provider}/login?${query}`
      log(`Opening your browser to sign in to ${PROVIDER_NAMES[provider]}. If it does not open, visit:`)
      log(target)
      log(`The page shows a code. Continue only if it is:  ${deviceCode(challenge)}`)
      ;(options.open ?? openBrowser)(target)
    })
  })

  let res: Response
  try {
    res = await fetch(`${server}/auth/device/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant, verifier }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (err) {
    throw new Error(`Cannot reach ${server}`, { cause: err })
  }
  if (!res.ok) throw new Error(`The server did not accept the sign-in (${res.status}). Try again.`)
  const body = (await res.json()) as { provider: CloudProvider; session: string; account?: SavedLogin['account'] }
  if (!body.session || body.provider !== provider) throw new Error('The server answered with something unexpected.')
  return {
    server,
    provider,
    session: body.session,
    account: { email: body.account?.email ?? '', name: body.account?.name ?? '' },
  }
}

/** The code on the server's confirmation page; see DeviceCode in server/internal/auth/device.go. */
export function deviceCode(challenge: string) {
  const digest = createHash('sha256').update(`aicialnote-device-code:${challenge}`).digest('hex')
  const code = digest.slice(0, 8).toUpperCase()
  return `${code.slice(0, 4)}-${code.slice(4)}`
}

/**
 * A server older than the device sign-in would treat the sign-in link as an ordinary web login: the browser would
 * end up in the web app and this program would wait for an answer that never comes. So ask first. An empty
 * exchange is refused by a server that has the route (400/401) and unknown to one that does not (404/405).
 */
async function checkDeviceSupport(server: string) {
  let status: number
  try {
    const res = await fetch(`${server}/auth/device/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    status = res.status
  } catch (err) {
    throw new Error(`Cannot reach ${server}`, { cause: err })
  }
  if (status === 404 || status === 405) {
    throw new Error(
      `${server} does not support signing in from this program yet. If you host it yourself, update it to the ` +
        'latest AicialNote; otherwise use a folder on this computer for now (--folder).',
    )
  }
}

async function onlyProvider(server: string): Promise<CloudProvider> {
  let list: Array<{ id: string }>
  try {
    const res = await fetch(`${server}/auth/providers`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    if (!res.ok) throw new Error(String(res.status))
    list = (await res.json()) as Array<{ id: string }>
  } catch (err) {
    throw new Error(`Cannot reach ${server}`, { cause: err })
  }
  const ids = list.map((p) => p.id).filter((id): id is CloudProvider => id === 'google' || id === 'microsoft')
  if (ids.length === 1) return ids[0]!
  if (ids.length === 0) throw new Error(`${server} has no drive sign-in configured.`)
  throw new Error(
    'Say which drive holds your vault: `aicialnote-mcp login google` or `aicialnote-mcp login microsoft`.',
  )
}

/** Hands the URL to the system's default browser. No shell is involved, so the URL is never interpreted. */
export function openBrowser(url: string) {
  const [command, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]]
  try {
    const child = spawn(command as string, args as string[], { stdio: 'ignore', detached: true })
    child.on('error', () => {})
    child.unref()
  } catch {
    // The URL was printed; the user can open it by hand.
  }
}

/** The page the browser lands on. Plain HTML, no script. */
function page(ok: boolean) {
  const [title, zh, en] = ok
    ? [
        'AicialNote',
        '已连接。可以关闭此页面，回到你的 AI 助手。',
        'Connected. You can close this tab and go back to your assistant.',
      ]
    : [
        'AicialNote',
        '登录没有完成。请回到终端查看原因，然后重试。',
        'The sign-in did not finish. See the terminal for the reason, then try again.',
      ]
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{font:16px/1.6 system-ui,sans-serif;max-width:32rem;margin:18vh auto;padding:0 1.5rem;color:#1f2328;background:#fff}@media(prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}}h1{font-size:1.25rem}</style></head><body><h1>${title}</h1><p>${zh}</p><p>${en}</p></body></html>`
}
