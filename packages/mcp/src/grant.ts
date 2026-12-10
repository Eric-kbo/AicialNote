import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'

/**
 * How much the assistant may do with passwords and 2FA. The user picks one of three modes for a vault:
 *
 * - **full**: the assistant works with passwords and 2FA like with everything else. Nothing is asked.
 * - **review**: every operation on a password or 2FA (reading one, saving, changing or deleting one) waits for
 *   the user to confirm it. This is the mode until the user chooses another.
 * - **deny**: the assistant cannot touch passwords and 2FA at all. Nothing is asked; such operations are refused.
 *
 * Everything in the vault that is not a password or 2FA is open to the assistant in all three modes.
 *
 * A confirmation is shown inside the assistant's own window when the client can show one (MCP elicitation), and
 * on a page in the user's browser otherwise. Either way the answer comes through the client or the browser, never
 * through the conversation, which is the one place the assistant can write.
 */

export type Mode = 'full' | 'review' | 'deny'
export const MODES: readonly Mode[] = ['full', 'review', 'deny']
export const DEFAULT_MODE: Mode = 'review'

export const isMode = (value: unknown): value is Mode => MODES.includes(value as Mode)

export interface ModeStore {
  /** The mode the user chose for this vault, or undefined when they have not chosen yet. */
  get(vault: string): Promise<Mode | undefined>
  set(vault: string, mode: Mode): Promise<void>
}

export function modeFilePath(env: NodeJS.ProcessEnv, home: string) {
  return join(env.AICIALNOTE_CONFIG_DIR?.trim() || join(home, '.aicialnote'), 'mcp-access.json')
}

interface ModeFile {
  vaults: Array<{ vault: string; mode: Mode; since: string }>
}

/**
 * The chosen mode on disk, per vault, so a choice made for one vault never carries over to another. The file is
 * read on every check: a change of mode takes effect at once, without restarting the assistant.
 */
export function fileModeStore(file: string, now: () => Date = () => new Date()): ModeStore {
  const read = async (): Promise<ModeFile> => {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<ModeFile>
      const vaults = Array.isArray(parsed.vaults)
        ? parsed.vaults.filter((v) => typeof v?.vault === 'string' && isMode(v.mode))
        : []
      return { vaults }
    } catch {
      return { vaults: [] }
    }
  }
  return {
    get: async (vault) => (await read()).vaults.find((v) => v.vault === vault)?.mode,
    set: async (vault, mode) => {
      const data = await read()
      const vaults = [...data.vaults.filter((v) => v.vault !== vault), { vault, mode, since: now().toISOString() }]
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`
      await writeFile(temp, `${JSON.stringify({ vaults }, null, 2)}\n`, { mode: 0o600 })
      try {
        await rename(temp, file)
      } catch (err) {
        await rm(temp, { force: true })
        throw err
      }
    },
  }
}

// --- pages in the browser ------------------------------------------------------------

/** What a page can be answered with: a mode on the settings page, yes or no on a confirmation. */
export type PageAnswer = Mode | 'allow' | 'refuse'

export type PageRequest =
  /** The settings page: pick one of the three modes. */
  | { type: 'mode'; vault: string; current?: Mode }
  /** One operation waiting for a yes or a no, for clients that cannot ask themselves. */
  | { type: 'confirm'; vault: string; summary: string; client?: string }

export interface AskOptions {
  request: PageRequest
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
  /** Resolves with the user's answer, or 'expired' when nobody answered in time. */
  answer: Promise<PageAnswer | 'expired'>
  close(): void
}

const PAGE_TTL = 5 * 60_000

/**
 * Opens a page in the user's browser and waits for the answer. The page is served by a listener on 127.0.0.1,
 * under a path only the browser is given, so nothing outside this computer can reach it and nothing that lacks
 * the path can answer.
 */
export function ask(options: AskOptions): Promise<Pending> {
  const { request } = options
  const path = `/${randomBytes(24).toString('base64url')}`
  const accepts = (choice: string | null): choice is PageAnswer =>
    request.type === 'mode' ? isMode(choice) : choice === 'allow' || choice === 'refuse'

  return new Promise((ready, failed) => {
    let settle: (a: PageAnswer | 'expired') => void = () => {}
    const answer = new Promise<PageAnswer | 'expired'>((resolve) => {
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
      if (req.method === 'GET')
        return html(200, request.type === 'mode' ? modePage(request, zh, path) : confirmPage(request, zh, path))
      // Only the form on our own page may answer. A browser says where a request came from.
      const site = req.headers['sec-fetch-site']
      if (req.method !== 'POST' || (site !== undefined && site !== 'same-origin')) return html(403, '')
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 1024) return html(400, '')
      }
      const choice = new URLSearchParams(body).get('choice')
      if (!accepts(choice)) return html(400, '')
      html(200, donePage(choice, zh))
      finish(choice)
    })
    const timer = setTimeout(() => finish('expired'), options.timeoutMs ?? PAGE_TTL)
    const finish = (result: PageAnswer | 'expired') => {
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
      ready({ url, answer, close: () => finish('expired') })
    })
  })
}

// --- the gate the tools use ----------------------------------------------------------

/** One operation waiting for the user's word. */
export interface Question {
  /** The exact operation, in the vault's language: "Read the password and 2FA code of ID-0012 linda". */
  summary: string
  vault: string
  /** The vault's language tag, for the wording around the summary. */
  locale: string
}

/**
 * Asks inside the assistant's own window. 'full' is the user answering "yes, and stop asking": the vault moves to
 * full access. 'unsupported' means the client has no way to show a question; the browser page takes over.
 */
export type Prompt = (question: Question) => Promise<'allow' | 'refuse' | 'full' | 'unsupported'>

export type Permit = { ok: true } | { ok: false; why: 'mode-deny' | 'refused' | 'unanswered' }

export interface SecretGate {
  mode(): Promise<Mode>
  /** Called before every operation on a password or 2FA. In review mode it asks and waits for the answer. */
  permit(summary: string, locale: string, client?: string): Promise<Permit>
}

export interface GateOptions {
  vault: string
  store: ModeStore
  open: (url: string) => void
  /** Set by `--access`: this mode applies whatever was chosen, for setups where nobody can be asked. */
  forced?: Mode
  /** How to ask in the client. Absent: only the browser page is used. */
  prompt?: Prompt
  /** Called for every answer in review mode and every change of mode, for the audit log. */
  onDecision?: (decision: 'allow' | 'refuse' | 'full', where: 'client' | 'browser', summary: string) => void
  /**
   * How long the browser page is waited for. Kept under the tool-call timeout of common MCP clients. A page that
   * is answered later answers nothing: the operation was already refused, and it has to be asked for again.
   */
  waitMs?: number
}

export function createGate(options: GateOptions): SecretGate {
  const mode = async () => options.forced ?? (await options.store.get(options.vault)) ?? DEFAULT_MODE

  return {
    mode,

    async permit(summary, locale, client) {
      const current = await mode()
      if (current === 'full') return { ok: true }
      if (current === 'deny') return { ok: false, why: 'mode-deny' }

      const asked = (await options.prompt?.({ summary, vault: options.vault, locale })) ?? 'unsupported'
      if (asked !== 'unsupported') {
        if (asked === 'full') await options.store.set(options.vault, 'full')
        options.onDecision?.(asked, 'client', summary)
        return asked === 'refuse' ? { ok: false, why: 'refused' } : { ok: true }
      }

      // The client cannot ask, so the browser does: one page for this one operation.
      const wait = options.waitMs ?? 50_000
      const page = await ask({
        request: { type: 'confirm', vault: options.vault, summary, client },
        open: options.open,
        timeoutMs: wait,
      })
      const answer = await page.answer
      if (answer === 'allow') {
        options.onDecision?.('allow', 'browser', summary)
        return { ok: true }
      }
      if (answer === 'expired') return { ok: false, why: 'unanswered' }
      options.onDecision?.('refuse', 'browser', summary)
      return { ok: false, why: 'refused' }
    },
  }
}

// --- page markup -------------------------------------------------------------------

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c)

const STYLE = `
:root{color-scheme:light dark;--bg:#fafafa;--surface:#fff;--fg:#18181b;--fg2:#52525b;--line:#e4e4e7;--accent:#2563eb;--on:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#0f0f10;--surface:#18181b;--fg:#f4f4f5;--fg2:#a1a1aa;--line:#2e2e33;--accent:#3b82f6}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
main{width:100%;max-width:460px;background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:28px}
.brand{font-size:13px;color:var(--fg2);margin:0 0 20px}
h1{font-size:19px;line-height:1.35;margin:0 0 10px;font-weight:600}
p{margin:0 0 14px;color:var(--fg2)}
strong{color:var(--fg);font-weight:600}
.box{border:1px solid var(--line);border-radius:8px;padding:12px 16px;margin:18px 0 16px}
.box span{display:block;font-size:12px;color:var(--fg2)}
.box b{font-weight:600;overflow-wrap:anywhere}
button{font:inherit;cursor:pointer;color:var(--fg);background:transparent;border:1px solid var(--line);border-radius:8px}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.option{display:block;width:100%;text-align:left;padding:12px 16px;margin-top:8px}
.option b{display:block;font-weight:600}
.option span{display:block;font-size:13px;color:var(--fg2);margin-top:2px}
.option.current{border-color:var(--accent)}
.option i{font-style:normal;font-size:12px;color:var(--accent);font-weight:600;margin-left:8px}
.plain{width:100%;margin-top:8px;padding:10px 16px;font-weight:600}
.plain.primary{border-color:var(--accent);background:var(--accent);color:var(--on)}
.small{font-size:13px;margin:16px 0 0}
code{font:13px ui-monospace,SFMono-Regular,Consolas,monospace}
`

const page = (lang: string, title: string, body: string) =>
  `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · AicialNote</title><style>${STYLE}</style></head><body><main><p class="brand">AicialNote</p>${body}</main></body></html>`

/** The three modes in words, shared by the settings page, the terminal and the tools. */
export const MODE_TEXT: Record<Mode, { zh: [name: string, detail: string]; en: [name: string, detail: string] }> = {
  full: {
    zh: [
      '完全访问',
      'AI 可以直接读取、新增、修改、删除密码和 2FA，不再询问。它读到的内容会发送给提供这个 AI 的公司；它也可能被读到的网页或文档误导而执行这些操作。',
    ],
    en: [
      'Full access',
      'The assistant reads, adds, changes and deletes passwords and 2FA without asking. What it reads is sent to the company that runs it, and it can be misled by a web page or a document into doing these things.',
    ],
  },
  review: {
    zh: ['手动审核', '每次涉及密码或 2FA 的操作，都先请你确认，你同意后才执行。'],
    en: [
      'Manual review',
      'Every operation on a password or 2FA waits for you to confirm it, and only happens if you agree.',
    ],
  },
  deny: {
    zh: ['拒绝权限', 'AI 不能读取、新增、修改、删除密码和 2FA，也不会询问。'],
    en: ['No access', 'The assistant cannot read, add, change or delete passwords and 2FA, and does not ask.'],
  },
}

function modePage(request: Extract<PageRequest, { type: 'mode' }>, zh: boolean, action: string) {
  const t = zh
    ? {
        title: 'AI 助手可以怎样操作密码？',
        lead: '不含密码的内容，AI 助手始终可以直接读写。这里决定的是密码和 2FA。',
        vault: '保管库',
        current: '当前',
        foot: '之后可以随时更改：在终端运行',
      }
    : {
        title: 'What may your assistant do with passwords?',
        lead: 'Your assistant can always read and write everything that is not a password. This decides passwords and 2FA.',
        vault: 'Vault',
        current: 'current',
        foot: 'You can change this at any time. In a terminal, run',
      }
  const option = (mode: Mode) => {
    const [name, detail] = MODE_TEXT[mode][zh ? 'zh' : 'en']
    const current = request.current === mode
    return (
      `<button class="option${current ? ' current' : ''}" type="submit" name="choice" value="${mode}">` +
      `<b>${name}${current ? `<i>${t.current}</i>` : ''}</b><span>${detail}</span></button>`
    )
  }
  return page(
    zh ? 'zh' : 'en',
    t.title,
    `<h1>${t.title}</h1><p>${t.lead}</p>` +
      `<div class="box"><span>${t.vault}</span><b>${esc(request.vault)}</b></div>` +
      `<form method="post" action="${action}">${option('review')}${option('full')}${option('deny')}</form>` +
      `<p class="small">${t.foot} <code>aicialnote-mcp access</code></p>`,
  )
}

function confirmPage(request: Extract<PageRequest, { type: 'confirm' }>, zh: boolean, action: string) {
  const who = request.client?.trim()
  const t = zh
    ? {
        title: '允许这个操作吗？',
        lead: `${who ? `<strong>${esc(who)}</strong>` : 'AI 助手'} 请求对你的保管库执行以下操作：`,
        op: '操作',
        vault: '保管库',
        allow: '允许',
        refuse: '不允许',
        foot: '这个页面约一分钟后失效。不想每次确认？在终端运行',
      }
    : {
        title: 'Allow this operation?',
        lead: `${who ? `<strong>${esc(who)}</strong>` : 'Your assistant'} wants to do this in your vault:`,
        op: 'Operation',
        vault: 'Vault',
        allow: 'Allow',
        refuse: 'Don’t allow',
        foot: 'This page expires in about a minute. To stop being asked, run in a terminal',
      }
  return page(
    zh ? 'zh' : 'en',
    t.title,
    `<h1>${t.title}</h1><p>${t.lead}</p>` +
      `<div class="box"><span>${t.op}</span><b>${esc(request.summary)}</b></div>` +
      `<div class="box"><span>${t.vault}</span><b>${esc(request.vault)}</b></div>` +
      `<form method="post" action="${action}">` +
      `<button class="plain primary" type="submit" name="choice" value="allow">${t.allow}</button>` +
      `<button class="plain" type="submit" name="choice" value="refuse">${t.refuse}</button></form>` +
      `<p class="small">${t.foot} <code>aicialnote-mcp access</code></p>`,
  )
}

function donePage(choice: PageAnswer, zh: boolean) {
  const close = zh ? '可以关闭此页面，回到你的 AI 助手。' : 'You can close this tab and go back to your assistant.'
  const title = isMode(choice)
    ? MODE_TEXT[choice][zh ? 'zh' : 'en'][0]
    : zh
      ? choice === 'allow'
        ? '已允许'
        : '未允许'
      : choice === 'allow'
        ? 'Allowed'
        : 'Not allowed'
  const detail = isMode(choice) ? `<p>${MODE_TEXT[choice][zh ? 'zh' : 'en'][1]}</p>` : ''
  return page(zh ? 'zh' : 'en', title, `<h1>${title}</h1>${detail}<p>${close}</p>`)
}
