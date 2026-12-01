import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createVaultMeta, VaultRemote } from '@aicialnote/core'
import { MemoryAdapter } from '@aicialnote/storage'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ask,
  createGate,
  fileModeStore,
  type Mode,
  type ModeStore,
  modeFilePath,
  type Prompt,
  type Question,
} from '../src/grant'
import { type AuditEntry, createHandlers } from '../src/handlers'
import { clientPrompt, createServer } from '../src/server'
import { Vault } from '../src/vault'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aicialnote-access-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const TOTP = 'JBSWY3DPEHPK3PXP'
const NO_FLAG = { secrets: false, writes: true }
type Answer = Awaited<ReturnType<Prompt>>

/** What the user does in the browser: load the page, then press one of its buttons. */
async function press(url: string, choice: string, headers: Record<string, string> = {}) {
  const page = await fetch(url)
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin', ...headers },
    body: `choice=${choice}`,
  })
  return { page, res }
}

const memoryStore = (initial?: Mode): ModeStore & { chosen: Map<string, Mode> } => {
  const chosen = new Map<string, Mode>(initial ? [['test vault', initial]] : [])
  return { chosen, get: async (v) => chosen.get(v), set: async (v, m) => void chosen.set(v, m) }
}

/**
 * A vault with one account, in the given mode. Questions in the client are answered by `answers`, in order; a
 * page in the browser is answered with `browser`.
 */
async function setup(
  mode: Mode | undefined,
  answers: Answer[] = [],
  options: { browser?: string; waitMs?: number } = {},
) {
  const storage = new MemoryAdapter()
  await new VaultRemote(storage).initMeta(createVaultMeta('zh'))
  const vault = new Vault(storage)
  // The owner fills the vault in the app; that is not what is being tested.
  await createHandlers(vault, { secrets: true, writes: true }).addAccounts({
    text: `linda@gmail.com----Pw-One!----backup@outlook.com----${TOTP}`,
  })
  const store = memoryStore(mode)
  const asked: Question[] = []
  const opened: string[] = []
  const log: AuditEntry[] = []
  const gate = createGate({
    vault: 'test vault',
    store,
    waitMs: options.waitMs ?? 5_000,
    prompt: async (question) => {
      asked.push(question)
      return answers.shift() ?? 'refuse'
    },
    open: (url) => {
      opened.push(url)
      if (options.browser) void press(url, options.browser)
    },
    onDecision: (decision, where) =>
      log.push({ action: decision === 'refuse' ? 'refused' : 'confirmed', detail: where }),
  })
  const tools = createHandlers(vault, NO_FLAG, (e) => log.push(e), gate)
  const files = () => storage.paths().filter((p) => !p.startsWith('readable/') && p !== 'index.json')
  return { tools, store, asked, opened, log, storage, files }
}
const passwordOf = (account: { cards: Array<{ fields: object[] }> }) => account.cards[0]!.fields[1]

/** Every operation on a password or 2FA, run once. Returns how each one ended. */
async function everySensitiveOperation(tools: Awaited<ReturnType<typeof setup>>['tools']) {
  const outcome = async (run: () => Promise<unknown>) =>
    run().then(
      () => 'done',
      (e: Error) => e.message,
    )
  const read = await tools.getAccount({ id: 'ID-0001', include_secrets: true })
  return {
    read: 'value' in (passwordOf(read) as object) ? 'done' : ((read as { secrets?: string }).secrets ?? ''),
    code: await outcome(() => tools.getTotpCodes({ id: 'ID-0001' })),
    add: await outcome(() => tools.addAccounts({ text: 'mark@gmail.com----Pw-Two!' })),
    change: await outcome(() => tools.updateAccount({ id: 'ID-0001', fields: [{ label: '密码', value: 'Pw-New!' }] })),
    remove: await outcome(() => tools.deleteAccount({ id: 'ID-0001' })),
  }
}
const ALL_DONE = { read: 'done', code: 'done', add: 'done', change: 'done', remove: 'done' }

describe('the three modes', () => {
  it('full access: every operation on passwords just works, and nobody is asked', async () => {
    const { tools, asked, opened } = await setup('full')
    expect(await everySensitiveOperation(tools)).toEqual(ALL_DONE)
    expect(asked).toEqual([])
    expect(opened).toEqual([])
    expect((await tools.overview()).access.passwordsAnd2fa).toMatch(/^full access/)
  })

  it('manual review: every operation waits for a yes, and is named exactly', async () => {
    const { tools, asked, log } = await setup('review', ['allow', 'allow', 'allow', 'allow', 'allow'])
    expect(await everySensitiveOperation(tools)).toEqual(ALL_DONE)
    expect(asked.map((q) => q.summary)).toEqual([
      '读取 ID-0001 linda 的密码和 2FA 验证码',
      '读取 ID-0001 linda 的 2FA 验证码',
      '保存 1 个带密码或 2FA 的新账号：mark',
      expect.stringMatching(/^修改 ID-0001 linda 的密码或 2FA/),
      expect.stringMatching(/^删除 ID-0001 linda/),
    ])
    expect(asked[0]).toMatchObject({ vault: 'test vault', locale: 'zh' })
    expect(log.filter((e) => e.action === 'confirmed')).toHaveLength(5)
    expect((await tools.overview()).access.passwordsAnd2fa).toMatch(/^manual review/)
  })

  it('manual review: a no stops the operation before anything is read or written', async () => {
    const { tools, asked, files, storage, log } = await setup('review', [])
    const before = files()
    const outcome = await everySensitiveOperation(tools)
    for (const result of Object.values(outcome)) expect(result).toMatch(/did not allow/)
    expect(asked).toHaveLength(5)
    // Five refusals, and the vault is exactly as it was: no file, no history copy, no reserved id.
    expect(files()).toEqual(before)
    expect((await storage.read('vault.json'))?.text).toContain('"nextSeq": 2')
    expect(log.map((e) => e.action)).toEqual(['refused', 'refused', 'refused', 'refused', 'refused'])
  })

  it('no access: every operation is refused without asking', async () => {
    const { tools, asked, opened, files } = await setup('deny', ['allow', 'allow', 'allow', 'allow', 'allow'])
    const before = files()
    const outcome = await everySensitiveOperation(tools)
    for (const result of Object.values(outcome)) expect(result).toMatch(/"no access"/)
    expect(asked).toEqual([])
    expect(opened).toEqual([])
    expect(files()).toEqual(before)
    expect((await tools.overview()).access.passwordsAnd2fa).toMatch(/^no access/)
  })

  it('is manual review until the user has chosen', async () => {
    const { tools, asked } = await setup(undefined, ['allow'])
    const account = await tools.getAccount({ id: 'ID-0001', include_secrets: true })
    expect(passwordOf(account)).toMatchObject({ value: 'Pw-One!' })
    expect(asked).toHaveLength(1)
  })

  it('leaves everything that is not a password alone, in every mode', async () => {
    for (const mode of ['full', 'review', 'deny'] as const) {
      const { tools, asked, opened } = await setup(mode)
      const account = await tools.getAccount({ id: 'ID-0001' })
      expect(account.cards[0]!.fields[0]).toMatchObject({ value: 'linda@gmail.com' })
      // Without include_secrets a password is never returned, not even with full access.
      expect(passwordOf(account)).toEqual({ label: '密码', type: 'password', hidden: true })
      expect((await tools.searchAccounts({ query: 'linda' })).total).toBe(1)
      await tools.updateAccount({
        id: 'ID-0001',
        status: 'banned',
        tags: ['主号'],
        append_notes: '被封',
        fields: [{ label: '辅助邮箱', value: 'new@outlook.com' }],
      })
      await tools.addAccounts({
        accounts: [{ name: '收货地址', fields: [{ label: '地址', value: '北京市朝阳区 1 号' }] }],
      })
      await tools.deleteAccount({ id: 'ID-0002' })
      const { created: notebook } = await tools.createNote({ kind: 'notebook', title: '运营' })
      await tools.updatePage({ id: notebook.id, title: '运营与规范' })
      expect(asked).toEqual([])
      expect(opened).toEqual([])
    }
  })

  it('does not ask about a change it cannot carry out anyway', async () => {
    const { tools, asked } = await setup('review', ['allow'])
    await expect(tools.updateAccount({ id: 'ID-0001', remove_fields: [{ label: '没有的字段' }] })).rejects.toThrow(
      /no field/,
    )
    await expect(
      tools.updateAccount({ id: 'ID-0001', status: '不存在', fields: [{ label: '密码', value: 'x' }] }),
    ).rejects.toThrow(/Unknown status/)
    expect(asked).toEqual([])
  })
})

describe('changing the mode', () => {
  it('"allow and switch to full access" in a confirmation ends the questions for this vault', async () => {
    const { tools, asked, store } = await setup('review', ['full'])
    const account = await tools.getAccount({ id: 'ID-0001', include_secrets: true })
    expect(passwordOf(account)).toMatchObject({ value: 'Pw-One!' })
    expect(store.chosen.get('test vault')).toBe('full')
    await tools.deleteAccount({ id: 'ID-0001' })
    expect(asked).toHaveLength(1)
  })

  it('takes effect at once in a running server, and never carries over to another vault', async () => {
    const { tools, asked, store } = await setup('full')
    await tools.getAccount({ id: 'ID-0001', include_secrets: true })
    store.chosen.set('test vault', 'deny')
    const denied = await tools.getAccount({ id: 'ID-0001', include_secrets: true })
    expect(passwordOf(denied)).toMatchObject({ hidden: true })
    store.chosen.set('test vault', 'review')
    await tools.getAccount({ id: 'ID-0001', include_secrets: true })
    expect(asked).toHaveLength(1)

    const other = createGate({ vault: 'another vault', store, open: () => {} })
    store.chosen.set('test vault', 'full')
    expect(await other.mode()).toBe('review')
  })

  it('--access overrides what was chosen', async () => {
    const store = memoryStore('full')
    expect(await createGate({ vault: 'test vault', store, open: () => {}, forced: 'deny' }).mode()).toBe('deny')
    expect(await createGate({ vault: 'test vault', store, open: () => {} }).mode()).toBe('full')
  })

  it('is kept on disk per vault', async () => {
    const file = modeFilePath({ AICIALNOTE_CONFIG_DIR: join(dir, 'cfg') }, dir)
    const store = fileModeStore(file, () => new Date('2026-11-30T02:00:00Z'))
    expect(await store.get('A')).toBeUndefined()
    await store.set('A', 'full')
    await store.set('B', 'deny')
    await store.set('A', 'review')
    expect(await store.get('A')).toBe('review')
    expect(await store.get('B')).toBe('deny')
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      vaults: [
        { vault: 'B', mode: 'deny', since: '2026-11-30T02:00:00.000Z' },
        { vault: 'A', mode: 'review', since: '2026-11-30T02:00:00.000Z' },
      ],
    })
  })
})

describe('manual review in a client that cannot show the question', () => {
  it('asks on a page in the browser, one page per operation', async () => {
    const { tools, opened, log } = await setup('review', ['unsupported', 'unsupported'], { browser: 'allow' })
    const account = await tools.getAccount({ id: 'ID-0001', include_secrets: true })
    expect(passwordOf(account)).toMatchObject({ value: 'Pw-One!' })
    await tools.deleteAccount({ id: 'ID-0001' })
    expect(opened).toHaveLength(2)
    expect(log.filter((e) => e.action === 'confirmed').map((e) => e.detail)).toEqual(['browser', 'browser'])
  })

  it('refuses when the user says no on the page', async () => {
    const { tools, files } = await setup('review', ['unsupported'], { browser: 'refuse' })
    const before = files()
    await expect(tools.deleteAccount({ id: 'ID-0001' })).rejects.toThrow(/did not allow/)
    expect(files()).toEqual(before)
  })

  it('refuses when nobody answers, and a late answer does not revive the operation', async () => {
    const { tools, opened, files } = await setup('review', ['unsupported'], { waitMs: 40 })
    const before = files()
    await expect(tools.deleteAccount({ id: 'ID-0001' })).rejects.toThrow(/did not answer in time/)
    // The page is gone with the question it belonged to.
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(
      await fetch(opened[0]!).then(
        (r) => r.status,
        () => 0,
      ),
    ).toBe(0)
    expect(files()).toEqual(before)
  })
})

describe('the confirmation inside the assistant (MCP elicitation)', () => {
  const VAULT = 'Google Drive (linda@gmail.com)'

  /** A real client and server over the protocol; the client answers elicitations with `reply`. */
  async function connect(
    reply: (() => { action: string; content?: Record<string, string> }) | null,
    mode: Mode = 'review',
  ) {
    const storage = new MemoryAdapter()
    await new VaultRemote(storage).initMeta(createVaultMeta('en'))
    const vault = new Vault(storage)
    await createHandlers(vault, { secrets: true, writes: true }).addAccounts({ text: 'linda@gmail.com----Pw-One!' })
    const store = memoryStore()
    store.chosen.set(VAULT, mode)
    const opened: string[] = []
    let prompt: Prompt | undefined
    const gate = createGate({
      vault: VAULT,
      store,
      waitMs: 3_000,
      open: (url) => void opened.push(url),
      prompt: async (q) => prompt!(q),
    })
    const handlers = createHandlers(vault, NO_FLAG, () => {}, gate)
    const server = createServer(handlers, { access: NO_FLAG, missingVaultHelp: '' })
    prompt = clientPrompt(server)

    const seen: Array<{ message: string; options: string[] }> = []
    const client = new Client({ name: 'Test Client', version: '0' }, { capabilities: reply ? { elicitation: {} } : {} })
    if (reply) {
      client.setRequestHandler(ElicitRequestSchema, async (request) => {
        const params = request.params as {
          message: string
          requestedSchema: { properties: Record<string, { oneOf: Array<{ const: string }> }> }
        }
        const options = params.requestedSchema.properties.decision!.oneOf.map((o) => o.const)
        seen.push({ message: params.message, options })
        return reply() as never
      })
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean
        content: Array<{ text: string }>
      }
      return { isError: Boolean(result.isError), text: result.content[0]!.text }
    }
    const tools = (await client.listTools()).tools.map((t) => t.name)
    return { call, seen, store, storage, opened, tools }
  }

  it('shows the operation and three answers, and acts on a yes', async () => {
    const { call, seen, tools } = await connect(() => ({ action: 'accept', content: { decision: 'allow' } }))
    const got = await call('get_account', { id: 'ID-0001', include_secrets: true })
    expect(JSON.parse(got.text).cards[0].fields[1]).toEqual({ label: 'Password', type: 'password', value: 'Pw-One!' })
    expect(seen[0]!.message).toContain('Read the password and 2FA code of ID-0001 linda')
    expect(seen[0]!.message).toContain(VAULT)
    expect(seen[0]!.options).toEqual(['allow', 'refuse', 'full'])
    // Manual review means every time: the same read asks again.
    await call('get_account', { id: 'ID-0001', include_secrets: true })
    expect(seen).toHaveLength(2)
    // There is no tool with which the assistant could change the mode or ask for more.
    expect(tools.filter((t) => /access|secret|mode|permission/.test(t))).toEqual([])
  })

  it('treats a closed dialog, a refusal and a made-up answer as a no, and writes nothing', async () => {
    for (const reply of [
      () => ({ action: 'cancel' }),
      () => ({ action: 'decline' }),
      () => ({ action: 'accept', content: { decision: 'refuse' } }),
    ]) {
      const { call, storage, store } = await connect(reply)
      const before = storage.paths()
      const result = await call('delete_account', { id: 'ID-0001' })
      expect(result.isError).toBe(true)
      expect(result.text).toMatch(/did not allow/)
      expect(storage.paths()).toEqual(before)
      expect(store.chosen.get(VAULT)).toBe('review')
    }
  })

  it('switches to full access when the user picks that, and stops asking', async () => {
    const { call, seen, store } = await connect(() => ({ action: 'accept', content: { decision: 'full' } }))
    expect((await call('delete_account', { id: 'ID-0001' })).isError).toBe(false)
    expect(store.chosen.get(VAULT)).toBe('full')
    expect((await call('add_accounts', { text: 'mark@gmail.com----Pw-Two!' })).isError).toBe(false)
    expect(seen).toHaveLength(1)
  })

  it('never shows a dialog with full access or with no access', async () => {
    const full = await connect(() => ({ action: 'accept', content: { decision: 'refuse' } }), 'full')
    expect((await full.call('delete_account', { id: 'ID-0001' })).isError).toBe(false)
    expect(full.seen).toEqual([])

    const none = await connect(() => ({ action: 'accept', content: { decision: 'allow' } }), 'deny')
    const result = await none.call('delete_account', { id: 'ID-0001' })
    expect(result.isError).toBe(true)
    expect(result.text).toMatch(/"no access"/)
    expect(none.seen).toEqual([])
  })

  it('opens the browser page for a client without elicitation, naming the client', async () => {
    const { call, opened } = await connect(null)
    const pending = call('delete_account', { id: 'ID-0001' })
    await expect.poll(() => opened.length).toBe(1)
    const html = await (await fetch(opened[0]!)).text()
    expect(html).toContain('Test Client')
    expect(html).toContain('Delete ID-0001 linda')
    await press(opened[0]!, 'allow')
    expect((await pending).isError).toBe(false)
  })
})

describe('pages in the browser', () => {
  it('the mode page explains the three modes, marks the current one, and takes only its own answers', async () => {
    let url = ''
    const pending = await ask({
      request: { type: 'mode', vault: 'E:\\AicialNote <b>', current: 'review' },
      open: (u) => void (url = u),
    })
    expect(new URL(url).hostname).toBe('127.0.0.1')
    const page = await fetch(url, { headers: { 'Accept-Language': 'zh-CN' } })
    const html = await page.text()
    expect(html).toContain('E:\\AicialNote &lt;b&gt;')
    for (const name of ['完全访问', '手动审核', '拒绝权限']) expect(html).toContain(name)
    // The risks of full access are written on its button.
    expect(html).toMatch(/value="full">.*发送给提供这个 AI 的公司.*误导/s)
    expect(html).toMatch(/class="option current"[^>]*value="review"/)
    expect(html).not.toMatch(/<script|<img|<link/)
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")

    // Not the page's path, a request from another site, and an answer this page does not offer: all refused.
    expect((await fetch(`${new URL(url).origin}/guess`)).status).toBe(404)
    expect((await press(url, 'full', { 'Sec-Fetch-Site': 'cross-site' })).res.status).toBe(403)
    expect((await press(url, 'allow')).res.status).toBe(400)

    const { res } = await press(url, 'full')
    expect(await res.text()).toContain('Full access')
    expect(await pending.answer).toBe('full')
  })

  it('the confirmation page shows the operation, takes yes or no, and expires', async () => {
    let url = ''
    const pending = await ask({
      request: { type: 'confirm', vault: 'v', summary: 'Delete ID-0001 <linda>', client: 'Cursor' },
      open: (u) => void (url = u),
    })
    const html = await (await fetch(url)).text()
    expect(html).toContain('Delete ID-0001 &lt;linda&gt;')
    expect(html).toContain('<strong>Cursor</strong>')
    // A mode is not an answer to a confirmation: this page cannot be used to gain full access.
    expect((await press(url, 'full')).res.status).toBe(400)
    await press(url, 'refuse')
    expect(await pending.answer).toBe('refuse')

    const unanswered = await ask({
      request: { type: 'confirm', vault: 'v', summary: 's' },
      open: () => {},
      timeoutMs: 30,
    })
    expect(await unanswered.answer).toBe('expired')
  })
})
