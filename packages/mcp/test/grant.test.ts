import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createVaultMeta, VaultRemote } from '@aicialnote/core'
import { MemoryAdapter } from '@aicialnote/storage'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ask, createGate, type Decision, fileGrantStore, type GrantStore, grantFilePath } from '../src/grant'
import { type AuditEntry, createHandlers } from '../src/handlers'
import { Vault } from '../src/vault'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aicialnote-grant-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** What the user does in the browser: load the page, then press one of its buttons. */
async function answer(url: string, choice: string, headers: Record<string, string> = {}) {
  const page = await fetch(url)
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'same-origin', ...headers },
    body: `choice=${choice}`,
  })
  return { page, res }
}

const memoryStore = (): GrantStore & { vaults: Set<string> } => {
  const vaults = new Set<string>()
  return {
    vaults,
    has: async (v) => vaults.has(v),
    add: async (v) => void vaults.add(v),
    clear: async () => {
      const n = vaults.size
      vaults.clear()
      return n
    },
  }
}

describe('consent page', () => {
  it('names the assistant and the vault, loads nothing, and takes the answer from its own form only', async () => {
    let opened = ''
    const pending = await ask({
      vault: 'Google Drive (linda@gmail.com)',
      client: '<b>Claude</b>',
      session: true,
      open: (url) => {
        opened = url
      },
    })
    expect(opened).toBe(pending.url)
    expect(new URL(opened).hostname).toBe('127.0.0.1')

    const page = await fetch(opened, { headers: { 'Accept-Language': 'zh-CN' } })
    const html = await page.text()
    expect(html).toContain('Google Drive (linda@gmail.com)')
    expect(html).toContain('&lt;b&gt;Claude&lt;/b&gt;')
    expect(html).toContain('允许 AI 助手读取密码吗')
    expect(html).not.toMatch(/<script|<img|<link/)
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")

    // Not the page's path, a request from another site, and a value the form does not offer: all refused.
    expect((await fetch(`${new URL(opened).origin}/guess`)).status).toBe(404)
    expect((await answer(opened, 'always', { 'Sec-Fetch-Site': 'cross-site' })).res.status).toBe(403)
    expect((await answer(opened, 'everything')).res.status).toBe(400)

    const { res } = await answer(opened, 'always')
    expect(res.status).toBe(200)
    expect(await pending.decision).toBe('always')
  })

  it('offers "this session only" only when asked from the assistant, and expires when nobody answers', async () => {
    let url = ''
    const fromTerminal = await ask({ vault: 'v', session: false, open: (u) => void (url = u) })
    expect(await (await fetch(url)).text()).not.toContain('value="session"')
    expect((await answer(url, 'session')).res.status).toBe(400)
    fromTerminal.close()
    expect(await fromTerminal.decision).toBe('expired')

    const unanswered = await ask({ vault: 'v', session: true, open: () => {}, timeoutMs: 30 })
    expect(await unanswered.decision).toBe('expired')
  })
})

describe('grants on disk', () => {
  it('are kept per vault and gone after revoke', async () => {
    const file = grantFilePath({ AICIALNOTE_CONFIG_DIR: join(dir, 'cfg') }, dir)
    const store = fileGrantStore(file, () => new Date('2026-11-27T02:00:00Z'))
    expect(await store.has('A')).toBe(false)
    await store.add('A')
    await store.add('A')
    expect(await store.has('A')).toBe(true)
    expect(await store.has('B')).toBe(false)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      allowed: [{ vault: 'A', since: '2026-11-27T02:00:00.000Z' }],
    })
    expect(await store.clear()).toBe(1)
    expect(await store.has('A')).toBe(false)
    expect(await store.clear()).toBe(0)
  })
})

describe('asking through the tools', () => {
  const TOTP = 'JBSWY3DPEHPK3PXP'

  async function setup(choice: Decision | 'ignore', options: { waitMs?: number } = {}) {
    const storage = new MemoryAdapter()
    await new VaultRemote(storage).initMeta(createVaultMeta('zh'))
    const vault = new Vault(storage)
    const store = memoryStore()
    const log: AuditEntry[] = []
    const opened: string[] = []
    const gate = createGate({
      vault: 'test vault',
      store,
      waitMs: options.waitMs ?? 5_000,
      open: (url) => {
        opened.push(url)
        if (choice !== 'ignore') void answer(url, choice)
      },
      onDecision: (d) => log.push({ action: d === 'deny' ? 'secrets_denied' : 'secrets_allowed', detail: d }),
    })
    const tools = createHandlers(vault, { secrets: false, writes: true }, (e) => log.push(e), gate)
    await tools.addAccounts({ text: `linda@gmail.com----Pw-One!----backup@outlook.com----${TOTP}` })
    log.length = 0
    return { tools, store, log, opened, vault }
  }
  const passwordOf = (account: { cards: Array<{ fields: object[] }> }) => account.cards[0]!.fields[1]

  it('gives the assistant everything but secrets until the user allows them', async () => {
    const { tools, opened } = await setup('always')
    const before = await tools.getAccount({ id: 'ID-0001' })
    expect(passwordOf(before)).toEqual({ label: '密码', type: 'password', hidden: true })
    expect(before).toMatchObject({ secrets: expect.stringMatching(/request_secret_access/) })
    expect(before.cards[0]!.fields[0]).toMatchObject({ value: 'linda@gmail.com' })
    await expect(tools.getTotpCodes({ id: 'ID-0001' })).rejects.toThrow(/request_secret_access/)
    // Reading without secrets and writing never open the page.
    await tools.updateAccount({ id: 'ID-0001', status: 'banned', fields: [{ label: '密码', value: 'Pw-Two!' }] })
    expect((await tools.searchAccounts({ query: 'linda' })).total).toBe(1)
    expect(opened).toEqual([])
  })

  it('remembers "allow" for the vault and asks only once', async () => {
    const { tools, store, log, opened, vault } = await setup('always')
    expect(await tools.requestSecretAccess('Claude')).toMatchObject({ allowed: true })
    expect(store.vaults.has('test vault')).toBe(true)
    expect(passwordOf(await tools.getAccount({ id: 'ID-0001' }))).toMatchObject({ value: 'Pw-One!' })
    expect((await tools.getTotpCodes({ id: 'ID-0001' })).codes[0]).toMatchObject({
      code: expect.stringMatching(/^\d{6}$/),
    })
    expect(await tools.requestSecretAccess('Claude')).toMatchObject({
      allowed: true,
      note: expect.stringMatching(/Already/),
    })
    expect(opened).toHaveLength(1)
    expect(log.map((e) => e.action)).toEqual(['secrets_allowed', 'read_secrets', 'read_2fa_code'])

    // A server started later (the assistant was restarted) finds the grant and does not ask.
    const later = createHandlers(
      vault,
      { secrets: false, writes: true },
      () => {},
      createGate({ vault: 'test vault', store, open: () => {} }),
    )
    expect(passwordOf(await later.getAccount({ id: 'ID-0001' }))).toMatchObject({ value: 'Pw-One!' })
    // Revoking takes effect at once, in servers that are already running.
    await store.clear()
    expect(passwordOf(await tools.getAccount({ id: 'ID-0001' }))).toMatchObject({ hidden: true })
  })

  it('keeps "this session only" in memory, so a restart asks again', async () => {
    const { tools, store, vault } = await setup('session')
    expect(await tools.requestSecretAccess()).toMatchObject({ allowed: true, note: expect.stringMatching(/session/) })
    expect(store.vaults.size).toBe(0)
    expect(passwordOf(await tools.getAccount({ id: 'ID-0001' }))).toMatchObject({ value: 'Pw-One!' })
    const restarted = createHandlers(
      vault,
      { secrets: false, writes: true },
      () => {},
      createGate({ vault: 'test vault', store, open: () => {} }),
    )
    expect(passwordOf(await restarted.getAccount({ id: 'ID-0001' }))).toMatchObject({ hidden: true })
  })

  it('stays hidden when the user says no', async () => {
    const { tools, store, log } = await setup('deny')
    expect(await tools.requestSecretAccess()).toMatchObject({
      allowed: false,
      note: expect.stringMatching(/not to allow/),
    })
    expect(store.vaults.size).toBe(0)
    expect(passwordOf(await tools.getAccount({ id: 'ID-0001' }))).toMatchObject({ hidden: true })
    expect(log.map((e) => e.action)).toEqual(['secrets_denied'])
  })

  it('does not hang the assistant while the user is away, and accepts a late answer', async () => {
    const { tools, opened, store } = await setup('ignore', { waitMs: 40 })
    expect(await tools.requestSecretAccess()).toMatchObject({
      allowed: false,
      note: expect.stringMatching(/not been answered/),
    })
    // Asking again joins the page that is already open instead of opening another.
    expect(await tools.requestSecretAccess()).toMatchObject({ allowed: false })
    expect(opened).toHaveLength(1)

    await answer(opened[0]!, 'always')
    await expect.poll(() => store.vaults.has('test vault')).toBe(true)
    expect(passwordOf(await tools.getAccount({ id: 'ID-0001' }))).toMatchObject({ value: 'Pw-One!' })
  })

  it('needs no asking when the owner started the server with --allow-secrets', async () => {
    const storage = new MemoryAdapter()
    await new VaultRemote(storage).initMeta(createVaultMeta('zh'))
    const opened: string[] = []
    const gate = createGate({ vault: 'v', store: memoryStore(), open: (u) => void opened.push(u) })
    const tools = createHandlers(new Vault(storage), { secrets: true, writes: true }, () => {}, gate)
    await tools.addAccounts({ text: 'linda@gmail.com----Pw-One!' })
    expect(passwordOf(await tools.getAccount({ id: 'ID-0001' }))).toMatchObject({ value: 'Pw-One!' })
    expect(await tools.requestSecretAccess()).toMatchObject({ allowed: true })
    expect(opened).toEqual([])
  })
})
