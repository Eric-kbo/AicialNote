import { createVaultMeta, parseItem, parseNote, parseVaultMeta, serialize, VaultRemote } from '@aicialnote/core'
import { type FileMeta, MemoryAdapter, type StorageAdapter, type WriteOptions } from '@aicialnote/storage'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { type Access, type AuditEntry, createHandlers } from '../src/handlers'
import { createServer } from '../src/server'
import { Vault } from '../src/vault'

const TOTP_SECRET = 'JBSWY3DPEHPK3PXP'
const FULL: Access = { secrets: true, writes: true }
const NO_SECRETS: Access = { secrets: false, writes: true }

async function setup(access: Access = FULL, storage: MemoryAdapter = new MemoryAdapter()) {
  await new VaultRemote(storage).initMeta(createVaultMeta('zh'))
  const vault = new Vault(storage)
  return { storage, vault, tools: createHandlers(vault, access) }
}

const fileOf = async (storage: StorageAdapter, path: string) => (await storage.read(path))?.text ?? ''
const itemPaths = (storage: MemoryAdapter) => storage.paths().filter((p) => p.startsWith('items/'))
const historyPaths = (storage: MemoryAdapter) => storage.paths().filter((p) => p.startsWith('history/'))

describe('saving accounts', () => {
  it('turns pasted lines into accounts, with ids, readable copies and an index', async () => {
    const { storage, tools } = await setup()
    const result = await tools.addAccounts({
      text: `linda@gmail.com----Pw-One!----backup@outlook.com----${TOTP_SECRET}\nmark@gmail.com----Pw-Two!----b2@outlook.com`,
      tags: ['批次A'],
    })
    expect(result.created).toBe(2)
    expect(result.accounts.map((a) => a.id)).toEqual(['ID-0001', 'ID-0002'])

    const items = await Promise.all(itemPaths(storage).map(async (p) => parseItem(await fileOf(storage, p))))
    expect(items.map((i) => i.name).sort()).toEqual(['linda', 'mark'])
    expect(items[0]!.tags).toEqual(['批次A'])
    const linda = items.find((i) => i.name === 'linda')!
    expect(linda.cards[0]!.fields.map((f) => [f.type, f.value])).toEqual([
      ['email', 'linda@gmail.com'],
      ['password', 'Pw-One!'],
      ['totp', TOTP_SECRET],
      ['email', 'backup@outlook.com'],
    ])

    expect(parseVaultMeta(await fileOf(storage, 'vault.json')).nextSeq).toBe(3)
    expect(storage.paths()).toContain('readable/ID-0001 linda.md')
    expect(storage.paths()).toContain('index.json')
    // What was just saved is confirmed by label only; the secrets are not sent back.
    expect(JSON.stringify(result)).not.toMatch(/Pw-One|Pw-Two|JBSWY/)
  })

  it('takes structured accounts, files them, and treats secret-looking labels as passwords', async () => {
    const { storage, tools } = await setup()
    const { created: notebook } = await tools.createNote({ kind: 'notebook', title: '工作' })
    const { created: section } = await tools.createNote({ kind: 'section', title: '代理', parent_id: notebook.id })
    const result = await tools.addAccounts({
      accounts: [
        {
          name: 'LA 住宅',
          template: 'proxy',
          fields: [
            { label: 'IP', value: '1.2.3.4:8080' },
            { label: '用户名', value: 'u1' },
            { label: '密码', value: 'proxy-pass' },
            { label: 'Panel token', value: 'tok_123' },
            { label: 'PIN', value: '4321', secret: true },
          ],
          status: '异常',
          notes: '限速 10M',
        },
      ],
      list_id: section.id,
    })
    const item = parseItem(await fileOf(storage, itemPaths(storage)[0]!))
    expect(item).toMatchObject({ name: 'LA 住宅', status: 'attention', notes: '限速 10M' })
    expect(item.location?.parentId).toBe(section.id)
    expect(item.cards[0]!.template).toBe('proxy')
    const typeOf = (label: string) => item.cards[0]!.fields.find((f) => f.label === label)?.type
    expect([typeOf('密码'), typeOf('Panel token'), typeOf('PIN')]).toEqual(['password', 'password', 'password'])
    expect(result.accounts[0]!.location).toBe('工作 / 代理')
    expect(JSON.stringify(result)).not.toMatch(/proxy-pass|tok_123|4321/)
  })

  it('files common synonyms under the card’s own fields, in the vault’s language', async () => {
    // What a real assistant sent for "代理 … 洛杉矶 到期 2026-12-31": labels of its own choosing, in English.
    const { storage, tools } = await setup()
    await tools.addAccounts({
      accounts: [
        {
          template: 'proxy',
          fields: [
            { label: 'Host', value: '45.77.12.3:1080' },
            { label: 'Location', value: '洛杉矶' },
            { label: 'Expiry date', value: '2026-12-31' },
          ],
        },
        {
          template: 'proxy',
          fields: [
            { label: 'IP', value: '1.2.3.4:8080' },
            { label: '城市', value: '纽约' },
            { label: '到期日', value: '2027-01-15' },
          ],
        },
      ],
    })
    for (const path of itemPaths(storage)) {
      const labels = parseItem(await fileOf(storage, path)).cards[0]!.fields.map((f) => f.label)
      expect(labels).toEqual(['地址', '地区', '过期时间'])
    }
  })

  it('saves nothing when the text holds no account details or the request is malformed', async () => {
    const { storage, tools } = await setup()
    await expect(tools.addAccounts({ text: '今天天气不错' })).rejects.toThrow(/nothing was saved/)
    await expect(tools.addAccounts({})).rejects.toThrow(/either/)
    await expect(
      tools.addAccounts({ accounts: [{ fields: [{ label: 'a', value: 'b' }], status: 'nope' }] }),
    ).rejects.toThrow(/Unknown status/)
    await expect(tools.addAccounts({ text: 'a@b.co pw', list_id: 'missing' })).rejects.toThrow(
      /section or an account list/,
    )
    expect(itemPaths(storage)).toEqual([])
    expect(parseVaultMeta(await fileOf(storage, 'vault.json')).nextSeq).toBe(1)
  })

  it('never reuses a display id, even when vault.json lags behind the items', async () => {
    const { storage, tools } = await setup()
    await tools.addAccounts({ text: 'a@gmail.com----p1\nb@gmail.com----p2\nc@gmail.com----p3' })
    // Another device restored an older vault.json.
    await storage.write('vault.json', serialize({ ...createVaultMeta('zh'), nextSeq: 2 }))
    const result = await tools.addAccounts({ text: 'd@gmail.com----p4' })
    expect(result.accounts[0]!.id).toBe('ID-0004')
    expect(parseVaultMeta(await fileOf(storage, 'vault.json')).nextSeq).toBe(5)
  })
})

describe('reading accounts', () => {
  const seed = (access: Access) =>
    setup(access).then(async (ctx) => {
      await ctx.tools.addAccounts({ text: `linda@gmail.com----Pw-One!----backup@outlook.com----${TOTP_SECRET}` })
      return ctx
    })

  it('returns an account without its secrets unless they are asked for', async () => {
    const { tools } = await seed(FULL)
    const account = await tools.getAccount({ id: 'ID-0001' })
    expect(account.cards[0]!.fields).toEqual([
      { label: '邮箱', type: 'email', value: 'linda@gmail.com' },
      { label: '密码', type: 'password', hidden: true },
      { label: '2FA', type: 'totp', hidden: true },
      { label: '辅助邮箱', type: 'email', value: 'backup@outlook.com' },
    ])
    expect(account).toMatchObject({ secrets: expect.stringMatching(/include_secrets/) })
  })

  it('refuses every operation on secrets when there is no way to ask the user', async () => {
    const { vault } = await seed(FULL)
    // No --allow-secrets and no gate: what the server does when it cannot reach a person.
    const tools = createHandlers(vault, NO_SECRETS)
    const account = await tools.getAccount({ id: 'ID-0001', include_secrets: true })
    expect(account.cards[0]!.fields[1]).toEqual({ label: '密码', type: 'password', hidden: true })
    await expect(tools.getTotpCodes({ id: 'ID-0001' })).rejects.toThrow(/Not allowed/)
    await expect(tools.addAccounts({ text: 'x@gmail.com----pw' })).rejects.toThrow(/Not allowed/)
    await expect(tools.deleteAccount({ id: 'ID-0001' })).rejects.toThrow(/Not allowed/)
    await tools.updateAccount({ id: 'ID-0001', status: 'banned' })
  })

  it('returns the password and the current 2FA code when asked, but never the 2FA secret', async () => {
    const { tools } = await seed(FULL)
    const account = await tools.getAccount({ id: '1', include_secrets: true })
    const [, password, twoFactor] = account.cards[0]!.fields
    expect(password).toEqual({ label: '密码', type: 'password', value: 'Pw-One!' })
    expect(twoFactor).toMatchObject({ label: '2FA', type: 'totp', code: expect.stringMatching(/^\d{6}$/) })
    expect(JSON.stringify(account)).not.toContain(TOTP_SECRET)

    const codes = await tools.getTotpCodes({ id: 'id-0001' })
    expect(codes.codes[0]).toMatchObject({ label: '2FA', code: expect.stringMatching(/^\d{6}$/) })
    expect(JSON.stringify(codes)).not.toContain(TOTP_SECRET)
  })

  it('searches without ever matching or returning a secret', async () => {
    const { tools } = await seed(FULL)
    await tools.addAccounts({ text: '1.2.3.4:8080:user1:pass1' })
    const all = await tools.searchAccounts({})
    expect(all.total).toBe(2)
    expect(JSON.stringify(all)).not.toMatch(/Pw-One|JBSWY|pass1/)
    expect((await tools.searchAccounts({ query: 'Pw-One' })).total).toBe(0)
    expect((await tools.searchAccounts({ query: 'LINDA gmail' })).accounts.map((a) => a.id)).toEqual(['ID-0001'])
    expect((await tools.searchAccounts({ query: '正常', limit: 1 })).showing).toBe(1)
    await expect(tools.getAccount({ id: 'ID-0099' })).rejects.toThrow(/no account/)
  })
})

describe('changing accounts', () => {
  it('sets fields by label and keeps the previous version in history', async () => {
    const { storage, tools } = await setup()
    await tools.addAccounts({ text: 'linda@gmail.com----Pw-One!' })
    const before = await fileOf(storage, itemPaths(storage)[0]!)

    const result = await tools.updateAccount({
      id: 'ID-0001',
      status: 'banned',
      append_notes: '2026-11-26 被封',
      fields: [
        { label: '密码', value: 'Pw-New!' },
        { label: '手机号', value: '+1 202 555 0100' },
      ],
    })
    const item = parseItem(await fileOf(storage, itemPaths(storage)[0]!))
    expect(item.status).toBe('banned')
    expect(item.notes).toBe('2026-11-26 被封')
    expect(item.cards[0]!.fields.map((f) => [f.label, f.type, f.value])).toEqual([
      ['邮箱', 'email', 'linda@gmail.com'],
      ['密码', 'password', 'Pw-New!'],
      ['手机号', 'phone', '+1 202 555 0100'],
    ])
    expect(historyPaths(storage)).toHaveLength(1)
    expect(await fileOf(storage, historyPaths(storage)[0]!)).toBe(before)
    expect(JSON.stringify(result)).not.toContain('Pw-New!')
  })

  it('renames the readable copy with the account', async () => {
    const { storage, tools } = await setup()
    await tools.addAccounts({ text: 'linda@gmail.com----Pw-One!' })
    await tools.updateAccount({ id: 'ID-0001', name: 'Linda 主号' })
    const readable = storage.paths().filter((p) => p.startsWith('readable/') && p.endsWith('.md'))
    expect(readable).toEqual(['readable/ID-0001 Linda 主号.md'])
  })

  it('changes nothing when it is unclear which field is meant', async () => {
    const { storage, tools } = await setup()
    await tools.addAccounts({ text: 'linda@gmail.com----Pw-One!' })
    await tools.updateAccount({ id: 'ID-0001', fields: [{ label: '密码', value: 'proxy-pw', card: '代理' }] })
    const before = await fileOf(storage, itemPaths(storage)[0]!)
    expect(parseItem(before).cards.map((c) => c.title)).toEqual(['Google', '代理'])

    await expect(tools.updateAccount({ id: 'ID-0001', fields: [{ label: '密码', value: 'x' }] })).rejects.toThrow(
      /2 times/,
    )
    await expect(tools.updateAccount({ id: 'ID-0001', remove_fields: [{ label: '没有的' }] })).rejects.toThrow(
      /no field/,
    )
    expect(await fileOf(storage, itemPaths(storage)[0]!)).toBe(before)

    await tools.updateAccount({ id: 'ID-0001', remove_fields: [{ label: '密码', card: '代理' }] })
    expect(parseItem(await fileOf(storage, itemPaths(storage)[0]!)).cards[1]!.fields).toEqual([])
  })

  it('applies the change on top of an edit another device made in the meantime', async () => {
    /** Lets "another device" write once, right before the first conditional write to an item. */
    class Racing extends MemoryAdapter {
      onItemWrite: (() => Promise<void>) | undefined
      override async write(path: string, text: string, options?: WriteOptions): Promise<FileMeta> {
        if (path.startsWith('items/') && typeof options?.ifMatch === 'string' && this.onItemWrite) {
          const other = this.onItemWrite
          this.onItemWrite = undefined
          await other()
        }
        return super.write(path, text, options)
      }
    }
    const storage = new Racing()
    const { tools } = await setup(FULL, storage)
    await tools.addAccounts({ text: 'linda@gmail.com----Pw-One!' })
    const path = itemPaths(storage)[0]!
    storage.onItemWrite = async () => {
      const theirs = parseItem(await fileOf(storage, path))
      theirs.tags = ['别的设备加的']
      await storage.write(path, serialize(theirs))
    }

    await tools.updateAccount({ id: 'ID-0001', status: 'retired' })
    const item = parseItem(await fileOf(storage, path))
    expect(item.status).toBe('retired')
    expect(item.tags).toEqual(['别的设备加的'])
    expect(historyPaths(storage).length).toBeGreaterThanOrEqual(1)
  })

  it('moves a deleted account to trash and clears its readable copy', async () => {
    const { storage, tools } = await setup()
    await tools.addAccounts({ text: 'a@gmail.com----p1\nb@gmail.com----p2' })
    const result = await tools.deleteAccount({ id: 'ID-0001' })
    expect(result.deleted).toBe('ID-0001')
    expect(itemPaths(storage)).toHaveLength(1)
    const trash = storage.paths().filter((p) => p.startsWith('trash/'))
    expect(trash).toHaveLength(1)
    expect(parseItem(await fileOf(storage, trash[0]!))).toMatchObject({
      displayId: 'ID-0001',
      deletedAt: expect.any(String),
    })
    expect(storage.paths()).not.toContain('readable/ID-0001 a.md')
    expect(JSON.parse(await fileOf(storage, 'index.json')).items).toHaveLength(1)
  })

  it('refuses to work on a vault written by a newer version, and writes nothing', async () => {
    const { storage, tools } = await setup()
    await tools.addAccounts({ text: 'linda@gmail.com----Pw-One!' })
    const path = itemPaths(storage)[0]!
    const newer = serialize({ ...parseItem(await fileOf(storage, path)), formatVersion: 99, future: true })
    await storage.write(path, newer)
    const before = storage.paths()

    await expect(tools.updateAccount({ id: 'ID-0001', name: 'x' })).rejects.toThrow(/newer/)
    await expect(tools.addAccounts({ text: 'b@gmail.com----p2' })).rejects.toThrow(/newer/)
    expect(storage.paths()).toEqual(before)
    expect(await fileOf(storage, path)).toBe(newer)
  })

  it('leaves a damaged file alone and reports it', async () => {
    const { storage, tools } = await setup()
    await tools.addAccounts({ text: 'linda@gmail.com----Pw-One!' })
    await storage.write('items/BROKEN.json', '{ not json')
    const overview = await tools.overview()
    expect(overview.accounts).toBe(1)
    expect(overview.unreadableFiles).toEqual(['items/BROKEN.json'])
    expect(await fileOf(storage, 'items/BROKEN.json')).toBe('{ not json')
  })

  it('does not believe a drive that suddenly lists no accounts at all', async () => {
    class Glitchy extends MemoryAdapter {
      blank = false
      override async list(dir: string): Promise<FileMeta[]> {
        return this.blank && dir === 'items' ? [] : super.list(dir)
      }
    }
    const storage = new Glitchy()
    const { vault, tools } = await setup(FULL, storage)
    await tools.addAccounts({ text: 'a@gmail.com----p1\nb@gmail.com----p2\nc@gmail.com----p3\nd@gmail.com----p4' })

    storage.blank = true
    expect((await vault.snapshot()).items).toHaveLength(4)
    storage.blank = false
    expect((await vault.snapshot()).items).toHaveLength(4)
  })
})

describe('audit', () => {
  it('records every read of a secret and every change, without any value from the vault', async () => {
    const storage = new MemoryAdapter()
    await new VaultRemote(storage).initMeta(createVaultMeta('zh'))
    const log: AuditEntry[] = []
    const tools = createHandlers(new Vault(storage), FULL, (entry) => log.push(entry))

    await tools.addAccounts({ text: `user1@gmail.com----Secret-1!----r1@x.com----${TOTP_SECRET}` })
    await tools.addAccounts({ text: 'new@gmail.com----Brand-New-Pw' })
    await tools.updateAccount({ id: 'ID-0002', fields: [{ label: '密码', value: 'Changed-Pw' }], status: 'banned' })
    await tools.getAccount({ id: 'ID-0001', include_secrets: true })
    await tools.getTotpCodes({ id: 'ID-0001' })
    await tools.deleteAccount({ id: 'ID-0002' })
    expect(log).toEqual([
      { action: 'add', account: 'ID-0001', name: 'user1' },
      { action: 'add', account: 'ID-0002', name: 'new' },
      { action: 'update', account: 'ID-0002', name: 'new', detail: 'fields, status' },
      { action: 'read_secrets', account: 'ID-0001', name: 'user1' },
      { action: 'read_2fa_code', account: 'ID-0001', name: 'user1' },
      { action: 'delete', account: 'ID-0002', name: 'new' },
    ])
    expect(JSON.stringify(log)).not.toMatch(/Secret-1|Brand-New-Pw|Changed-Pw|JBSWY/)
  })

  it('logs nothing when secrets are hidden or the account has none', async () => {
    const storage = new MemoryAdapter()
    await new VaultRemote(storage).initMeta(createVaultMeta('zh'))
    const vault = new Vault(storage)
    await createHandlers(vault, FULL).addAccounts({ text: 'user1@gmail.com----Secret-1!' })
    await createHandlers(vault, FULL).addAccounts({
      accounts: [{ name: '收货地址', fields: [{ label: '地址', value: '北京市朝阳区 1 号' }] }],
    })
    const log: AuditEntry[] = []
    await createHandlers(vault, NO_SECRETS, (entry) => log.push(entry)).getAccount({
      id: 'ID-0001',
      include_secrets: true,
    })
    await createHandlers(vault, FULL, (entry) => log.push(entry)).getAccount({ id: 'ID-0002' })
    expect(log).toEqual([])
  })
})

describe('notes', () => {
  it('creates the tree, writes pages from Markdown, appends, and keeps history', async () => {
    const { storage, tools } = await setup()
    const { created: notebook } = await tools.createNote({ kind: 'notebook', title: '运营' })
    const { created: section } = await tools.createNote({ kind: 'section', title: '流程', parent_id: notebook.id })
    const { created: page } = await tools.createNote({
      kind: 'page',
      title: '注册流程',
      parent_id: section.id,
      markdown: '## 步骤\n\n1. 换代理\n2. 注册',
    })
    expect(page.path).toBe('运营 / 流程 / 注册流程')
    await expect(tools.createNote({ kind: 'page', title: 'x', parent_id: notebook.id })).rejects.toThrow(/section/)

    await tools.updatePage({ id: page.id, markdown: '- [ ] 绑定手机' })
    const read = await tools.readPage({ id: page.id })
    expect(read).toMatchObject({ title: '注册流程', markdown: '## 步骤\n\n1. 换代理\n2. 注册\n\n- [ ] 绑定手机' })
    expect(storage.paths().filter((p) => p.startsWith(`history/${page.id}/`))).toHaveLength(1)
    expect(parseNote(await fileOf(storage, `notes/${page.id}.json`)).kind).toBe('page')
    expect(storage.paths().some((p) => p.startsWith('readable/笔记/注册流程'))).toBe(true)

    expect((await tools.searchNotes({ query: '绑定' })).notes[0]).toMatchObject({
      id: page.id,
      snippet: '步骤 换代理 注册 绑定手机',
    })
    expect(await tools.listNotes()).toBe(
      [
        `- notebook "运营" id=${notebook.id}`,
        `  - section "流程" id=${section.id}`,
        `    - page "注册流程" id=${page.id}`,
      ].join('\n'),
    )

    await expect(tools.updatePage({ id: section.id, markdown: 'x' })).rejects.toThrow(/Only pages/)
    await tools.updatePage({ id: section.id, title: '流程与规范' })
    expect(parseNote(await fileOf(storage, `notes/${section.id}.json`)).title).toBe('流程与规范')
  })
})

describe('over the protocol', () => {
  async function connect(access: Access, storage = new MemoryAdapter()) {
    const vault = new Vault(storage)
    const server = createServer(createHandlers(vault, access), { access, missingVaultHelp: 'SETUP HELP' })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '0' })
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
    return { client, storage }
  }
  const textOf = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]!.text

  it('offers only the tools the access level allows', async () => {
    const names = async (access: Access) => {
      const { client } = await connect(access)
      return (await client.listTools()).tools.map((t) => t.name)
    }
    const all = await names(FULL)
    expect(all).toContain('delete_account')
    // The tools for secrets are always there: whether they answer is the user's decision, made at run time.
    expect(await names(NO_SECRETS)).toEqual(all)
    expect(await names({ secrets: true, writes: false })).toEqual([
      'vault_overview',
      'search_accounts',
      'get_account',
      'get_totp_code',
      'list_notes',
      'search_notes',
      'read_page',
    ])
  })

  it('explains the setup when the folder holds no vault, and never creates one by itself', async () => {
    const { client, storage } = await connect(FULL)
    const result = await client.callTool({ name: 'add_accounts', arguments: { text: 'a@gmail.com----pw' } })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe('SETUP HELP')
    expect(storage.paths()).toEqual([])
  })

  it('saves and reads back through tool calls', async () => {
    const storage = new MemoryAdapter()
    await new VaultRemote(storage).initMeta(createVaultMeta('en'))
    const { client } = await connect(FULL, storage)
    const added = await client.callTool({ name: 'add_accounts', arguments: { text: 'a@gmail.com----pw-9' } })
    expect(added.isError).toBeFalsy()
    const got = JSON.parse(
      textOf(await client.callTool({ name: 'get_account', arguments: { id: 'ID-0001', include_secrets: true } })),
    )
    expect(got.cards[0].fields[1]).toEqual({ label: 'Password', type: 'password', value: 'pw-9' })
    const bad = await client.callTool({ name: 'get_account', arguments: { id: 'ID-0002' } })
    expect(bad.isError).toBe(true)
  })
})
