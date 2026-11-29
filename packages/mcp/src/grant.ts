import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'

/**
 * The user's permission for the assistant to read passwords and 2FA codes.
 *
 * Everything else in the vault is open to the assistant from the start. Secrets are the one thing that needs a
 * decision by the person, made where the assistant cannot make it for them: on a page in their own browser. It is
 * asked once. "Allow" is remembered for this vault until the user turns it off; "only this session" lasts until
 * the server is restarted.
 */

export type Decision = 'always' | 'session' | 'deny'

export interface GrantStore {
  has(vault: string): Promise<boolean>
  add(vault: string): Promise<void>
  /** Returns how many vaults had a grant. */
  clear(): Promise<number>
}

export function grantFilePath(env: NodeJS.ProcessEnv, home: string) {
  return join(env.AICIALNOTE_CONFIG_DIR?.trim() || join(home, '.aicialnote'), 'mcp-secrets.json')
}

interface GrantFile {
  allowed: Array<{ vault: string; since: string }>
}

/**
 * Grants on disk, one per vault, so permission given for one vault never carries over to another. The file is
 * read on every check: `aicialnote-mcp revoke` takes effect at once, without restarting the assistant.
 */
export function fileGrantStore(file: string, now: () => Date = () => new Date()): GrantStore {
  const read = async (): Promise<GrantFile> => {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<GrantFile>
      const allowed = Array.isArray(parsed.allowed) ? parsed.allowed.filter((g) => typeof g?.vault === 'string') : []
      return { allowed }
    } catch {
      return { allowed: [] }
    }
  }
  const write = async (data: GrantFile) => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    try {
      await rename(temp, file)
    } catch (err) {
      await rm(temp, { force: true })
      throw err
    }
  }
  return {
    has: async (vault) => (await read()).allowed.some((g) => g.vault === vault),
    add: async (vault) => {
      const data = await read()
      if (data.allowed.some((g) => g.vault === vault)) return
      await write({ allowed: [...data.allowed, { vault, since: now().toISOString() }] })
    },
    clear: async () => {
      const count = (await read()).allowed.length
      await rm(file, { force: true })
      return count
    },
  }
}

// --- asking ------------------------------------------------------------------------

export interface AskOptions {
  /** Shown on the page, so the user knows which vault they are deciding about. */
  vault: string
  /** The assistant's own name, as it introduced itself. Absent when asked from the terminal. */
  client?: string
  /** Offer "only this session". Pointless when asked from the terminal, where there is no session. */
  session: boolean
  open: (url: string) => void
  /** How long the page stays valid. */
  timeoutMs?: number
  /**
   * Keep the process running until the page is answered. On for the terminal command, which has nothing else to
   * wait for; off inside the MCP server, which must be free to exit when the assistant closes it.
   */
  keepAlive?: boolean
}

export interface Pending {
  url: string
  /** Resolves with the user's choice, or 'expired' when nobody answered in time. */
  decision: Promise<Decision | 'expired'>
  close(): void
}

const PAGE_TTL = 5 * 60_000

/**
 * Opens the consent page in the user's browser. The page is served by a listener on 127.0.0.1, under a path only
 * the browser is given, so nothing outside this computer can reach it and nothing that lacks the path can answer.
 */
export function ask(options: AskOptions): Promise<Pending> {
  const token = randomBytes(24).toString('base64url')
  const path = `/${token}`
  return new Promise((ready, failed) => {
    let settle: (d: Decision | 'expired') => void = () => {}
    const decision = new Promise<Decision | 'expired'>((resolve) => {
      settle = resolve
    })
    const http = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const zh = /^zh/i.test(req.headers['accept-language'] ?? '')
      const html = (status: number, body: string) => {
        res.writeHead(status, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
        })
        res.end(body)
      }
      if (url.pathname !== path) return html(404, '')
      if (req.method === 'GET') return html(200, askPage(options, zh, path))
      // Only the form on our own page may answer. A browser says where a request came from.
      const site = req.headers['sec-fetch-site']
      if (req.method !== 'POST' || (site !== undefined && site !== 'same-origin')) return html(403, '')
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 1024) return html(400, '')
      }
      const choice = new URLSearchParams(body).get('choice')
      if (choice !== 'always' && choice !== 'deny' && !(choice === 'session' && options.session)) return html(400, '')
      html(200, donePage(choice, zh))
      finish(choice)
    })
    const timer = setTimeout(() => finish('expired'), options.timeoutMs ?? PAGE_TTL)
    const finish = (result: Decision | 'expired') => {
      clearTimeout(timer)
      settle(result)
      // Let the answer page reach the browser before the listener goes away.
      setTimeout(() => {
        http.close()
        http.closeAllConnections()
      }, 200).unref()
    }
    http.on('error', failed)
    http.listen(0, '127.0.0.1', () => {
      const { port } = http.address() as AddressInfo
      const url = `http://127.0.0.1:${port}${path}`
      if (!options.keepAlive) {
        http.unref()
        timer.unref()
      }
      options.open(url)
      ready({ url, decision, close: () => finish('expired') })
    })
  })
}

// --- the gate the tools use ----------------------------------------------------------

export type RequestResult = Decision | 'pending' | 'already'

export interface SecretGate {
  allowed(): Promise<boolean>
  /** Asks the user (or joins a question that is already open) and waits a while for the answer. */
  request(client?: string): Promise<RequestResult>
}

export interface GateOptions {
  vault: string
  store: GrantStore
  open: (url: string) => void
  /** Called once the user has decided, for the audit log. */
  onDecision?: (decision: Decision) => void
  /**
   * How long one request waits for the answer. Kept under the tool-call timeout of common MCP clients; the page
   * stays open longer, and a later answer still counts.
   */
  waitMs?: number
  pageTtlMs?: number
}

export function createGate(options: GateOptions): SecretGate {
  let session = false
  let pending: Pending | undefined

  const allowed = async () => session || (await options.store.has(options.vault))

  return {
    allowed,
    async request(client) {
      if (await allowed()) return 'already'
      if (!pending) {
        const opened = await ask({
          vault: options.vault,
          client,
          session: true,
          open: options.open,
          timeoutMs: options.pageTtlMs,
        })
        pending = opened
        void opened.decision.then(async (result) => {
          if (pending === opened) pending = undefined
          if (result === 'expired') return
          if (result === 'session') session = true
          if (result === 'always') await options.store.add(options.vault)
          options.onDecision?.(result)
        })
      }
      const waited = new Promise<'pending'>((resolve) => {
        setTimeout(() => resolve('pending'), options.waitMs ?? 45_000).unref()
      })
      const result = await Promise.race([pending.decision, waited])
      if (result === 'expired') return 'pending'
      // The grant is stored by the handler above; wait for it, so "always" is on disk before the tool answers.
      if (result === 'always') await options.store.add(options.vault)
      if (result === 'session') session = true
      return result
    },
  }
}

// --- pages -------------------------------------------------------------------------

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c)

const STYLE = `
:root{color-scheme:light dark;--bg:#fafafa;--surface:#fff;--fg:#18181b;--fg2:#52525b;--line:#e4e4e7;--accent:#2563eb;--on:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#0f0f10;--surface:#18181b;--fg:#f4f4f5;--fg2:#a1a1aa;--line:#2e2e33;--accent:#3b82f6}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
main{width:100%;max-width:440px;background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:28px}
.brand{font-size:13px;color:var(--fg2);margin:0 0 20px}
h1{font-size:19px;line-height:1.35;margin:0 0 10px;font-weight:600}
p{margin:0 0 14px;color:var(--fg2)}
strong{color:var(--fg);font-weight:600}
.vault{border:1px solid var(--line);border-radius:8px;padding:12px 16px;margin:18px 0 16px}
.vault span{display:block;font-size:12px;color:var(--fg2)}
.vault b{font-weight:600;overflow-wrap:anywhere}
ul{margin:0 0 18px;padding-left:20px;color:var(--fg2);font-size:13px}
li{margin:0 0 6px}
button{width:100%;margin-top:8px;padding:10px 16px;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--fg);font:inherit;font-weight:600;cursor:pointer}
button.primary{border-color:var(--accent);background:var(--accent);color:var(--on)}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.small{font-size:13px;margin:16px 0 0}
code{font:13px ui-monospace,SFMono-Regular,Consolas,monospace}
`

const page = (lang: string, title: string, body: string) =>
  `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · AicialNote</title><style>${STYLE}</style></head><body><main><p class="brand">AicialNote</p>${body}</main></body></html>`

function askPage(options: AskOptions, zh: boolean, action: string) {
  const who = options.client?.trim()
  const t = zh
    ? {
        title: '允许 AI 助手读取密码吗？',
        lead: who
          ? `<strong>${esc(who)}</strong> 正在申请读取这个保管库中的密码和 2FA 验证码。`
          : '你正在决定 AI 助手能否读取这个保管库中的密码和 2FA 验证码。',
        vault: '保管库',
        points: [
          '不允许时，它仍然可以读取、添加和整理其他所有内容，密码和 2FA 会显示为“已隐藏”。',
          '允许后，它可以读取这个保管库里任何账号的密码和当前 2FA 验证码。“仅本次”在 AI 助手重启后失效。',
          '它读到的内容会发送给提供这个 AI 的公司。',
        ],
        always: '允许',
        session: '仅本次允许',
        deny: '不允许',
        off: '之后可以随时关闭：在终端运行',
      }
    : {
        title: 'Let your assistant read passwords?',
        lead: who
          ? `<strong>${esc(who)}</strong> is asking to read the passwords and 2FA codes in this vault.`
          : 'You are deciding whether your assistant may read the passwords and 2FA codes in this vault.',
        vault: 'Vault',
        points: [
          'Without this it can still read, add and organise everything else. Passwords and 2FA show as “hidden”.',
          'With it, it can read the password and the current 2FA code of any account in this vault. “This session only” ends when the assistant restarts.',
          'Whatever it reads is sent to the company that runs the assistant.',
        ],
        always: 'Allow',
        session: 'Allow for this session only',
        deny: 'Don’t allow',
        off: 'You can turn this off at any time. In a terminal, run',
      }
  const choice = (value: Decision, label: string, primary = false) =>
    `<button${primary ? ' class="primary"' : ''} type="submit" name="choice" value="${value}">${label}</button>`
  return page(
    zh ? 'zh' : 'en',
    t.title,
    `<h1>${t.title}</h1><p>${t.lead}</p>` +
      `<div class="vault"><span>${t.vault}</span><b>${esc(options.vault)}</b></div>` +
      `<ul>${t.points.map((p) => `<li>${p}</li>`).join('')}</ul>` +
      `<form method="post" action="${action}">${choice('always', t.always, true)}` +
      `${options.session ? choice('session', t.session) : ''}${choice('deny', t.deny)}</form>` +
      `<p class="small">${t.off} <code>aicialnote-mcp revoke</code></p>`,
  )
}

function donePage(choice: Decision, zh: boolean) {
  const [title, text] = zh
    ? choice === 'deny'
      ? ['未允许', '密码和 2FA 保持隐藏。可以关闭此页面。']
      : ['已允许', '可以关闭此页面，回到你的 AI 助手。']
    : choice === 'deny'
      ? ['Not allowed', 'Passwords and 2FA stay hidden. You can close this tab.']
      : ['Allowed', 'You can close this tab and go back to your assistant.']
  return page(zh ? 'zh' : 'en', title, `<h1>${title}</h1><p>${text}</p>`)
}
