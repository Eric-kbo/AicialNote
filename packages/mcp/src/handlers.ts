import {
  ancestors,
  type Card,
  childrenOf,
  createCard,
  createField,
  createItem,
  docToMarkdown,
  docToText,
  entryToCard,
  expiries,
  type Field,
  type FieldType,
  getTemplate,
  guessName,
  guessTemplate,
  type Item,
  type Note,
  type NoteTree,
  noteSearchText,
  type ParsedEntry,
  parsePaste,
  pick,
  ROLE_DEFAULTS,
  searchText,
  TEMPLATES,
  totp,
  type VaultMeta,
} from '@aicialnote/core'
import type { Mode, SecretGate } from './grant'
import { markdownToBlocks, markdownToDoc, type PMNode } from './markdown'
import { findItem, InputError, type Snapshot, type Vault } from './vault'

export interface Access {
  /** Passwords and 2FA codes may be returned to the assistant. Off: they are replaced by a marker. */
  secrets: boolean
  /** The assistant may add, change and delete. Off: read only. */
  writes: boolean
}

/** One line of the audit log. Never holds a value from the vault other than an account's id and name. */
export interface AuditEntry {
  action:
    | 'read_secrets'
    | 'read_2fa_code'
    | 'confirmed'
    | 'refused'
    | 'access_mode'
    | 'add'
    | 'update'
    | 'delete'
    | 'note_create'
    | 'note_update'
  account?: string
  name?: string
  detail?: string
}

export interface FieldInput {
  label: string
  value: string
  /** Store the value as a password: masked in the app and kept out of search. */
  secret?: boolean
}

export interface AccountInput {
  name?: string
  template?: string
  fields: FieldInput[]
  status?: string
  tags?: string[]
  notes?: string
}

const SECRET_TYPES = new Set<FieldType>(['password', 'totp'])
/** Labels whose value is a secret even when the label is not one a template knows. */
const SECRET_LABEL = /pass|pwd|secret|token|api[\s_-]?key|private[\s_-]?key|密码|口令|密钥|秘钥|令牌|私钥/i

const norm = (s: string) => s.trim().toLowerCase()

/**
 * What the tools do, as plain functions: arguments in, a JSON-friendly result out. `server.ts` puts them behind the
 * MCP protocol. Nothing here returns a password or a 2FA code unless `access.secrets` is on, and a 2FA secret (the
 * seed) is never returned at all, only the code it currently produces.
 */
export function createHandlers(
  vault: Vault,
  access: Access,
  audit: (entry: AuditEntry) => void = () => {},
  gate?: SecretGate,
) {
  // --- sensitive operations wait for the user ------------------------------------

  /** The mode the user chose for passwords and 2FA: full access, manual review, or no access (see grant.ts). */
  const mode = async (): Promise<Mode> => (access.secrets ? 'full' : ((await gate?.mode()) ?? 'deny'))

  /** The assistant's own name, for the confirmation page. Set by the server once a client has connected. */
  let client: string | undefined

  /**
   * Stands in front of every operation on passwords and 2FA. Returns nothing when the operation may go ahead, and
   * otherwise the sentence the assistant gets instead of a result. Nothing is read or written before this
   * returns, so a "no" leaves no trace in the vault.
   */
  const permit = async (summary: string, locale: string): Promise<string | undefined> => {
    if (access.secrets) return undefined
    const NO_ACCESS =
      'Not allowed: the user has set this vault to "no access" for passwords and 2FA. Nothing was read or ' +
      'changed. Go on without it. Only the user can change that, with `aicialnote-mcp access` in a terminal.'
    if (!gate) return NO_ACCESS
    const result = await gate.permit(summary, locale, client)
    if (result.ok) return undefined
    switch (result.why) {
      case 'mode-deny':
        return NO_ACCESS
      case 'refused':
        return 'The user did not allow this. Nothing was read or changed. Go on without it, and do not try again unless they ask.'
      case 'unanswered':
        return (
          'The user has to confirm this, and did not answer in time: a page was opened in their browser. Nothing ' +
          'was read or changed. Tell them, and repeat the operation when they are ready.'
        )
    }
  }

  const zh = (locale: string) => /^zh/i.test(locale)
  const named = (item: Item) => `${item.displayId}${item.name ? ` ${item.name}` : ''}`

  const hasSecrets = (item: Item) =>
    item.cards.some((card) => card.fields.some((f) => SECRET_TYPES.has(f.type) && f.value))

  /** The secret fields of an item as one string, to tell whether a change touches them. */
  const secretsOf = (item: Item) =>
    JSON.stringify(
      item.cards.flatMap((card) =>
        card.fields.filter((f) => SECRET_TYPES.has(f.type)).map((f) => [card.id, f.id, f.label, f.type, f.value]),
      ),
    )

  // --- views -------------------------------------------------------------------

  const statusLabel = (meta: VaultMeta, id: string) => meta.statuses.find((s) => s.id === id)?.label ?? id

  const resolveStatus = (meta: VaultMeta, wanted: string) => {
    const hit = meta.statuses.find((s) => s.id === norm(wanted) || norm(s.label) === norm(wanted))
    if (hit) return hit.id
    throw new InputError(
      `Unknown status "${wanted}". Use one of: ${meta.statuses.map((s) => `${s.label} (${s.id})`).join(', ')}.`,
    )
  }

  const locationOf = (tree: NoteTree, id: string) =>
    ancestors(tree, id)
      .map((n) => n.title || '…')
      .join(' / ')

  const summary = (item: Item, snap: Snapshot) => {
    const location = locationOf(snap.tree, item.id)
    const expiring = expiries(item)
    return {
      id: item.displayId,
      name: item.name,
      status: statusLabel(snap.meta, item.status),
      ...(item.tags.length ? { tags: item.tags } : {}),
      cards: item.cards.map((card) => ({
        title: card.title,
        // The first few values that identify the card: the login, the address. Never a secret.
        shows: card.fields
          .filter((f) => !SECRET_TYPES.has(f.type) && f.type !== 'multiline' && f.value.trim())
          .slice(0, 3)
          .map((f) => `${f.label}: ${clip(f.value, 80)}`),
      })),
      ...(location ? { location } : {}),
      ...(expiring.length
        ? {
            expires: expiring.map((e) => ({
              what: `${e.cardTitle} · ${e.field.label}`,
              on: e.field.value,
              daysLeft: e.daysLeft,
            })),
          }
        : {}),
      updated: item.updatedAt,
    }
  }

  const fieldView = async (field: Field, showSecrets: boolean) => {
    const base = { label: field.label, type: field.type }
    if (!field.value) return { ...base, value: '' }
    if (field.type === 'password') return showSecrets ? { ...base, value: field.value } : { ...base, hidden: true }
    if (field.type === 'totp') {
      if (!showSecrets) return { ...base, hidden: true }
      const code = await totp(field.value)
      return code
        ? { ...base, code: code.code, validForSeconds: code.remaining }
        : { ...base, error: 'The stored 2FA secret is not valid, so no code can be made from it.' }
    }
    return { ...base, value: field.value }
  }

  const detail = async (item: Item, snap: Snapshot, showSecrets: boolean) => {
    const location = locationOf(snap.tree, item.id)
    return {
      id: item.displayId,
      internalId: item.id,
      name: item.name,
      status: statusLabel(snap.meta, item.status),
      tags: item.tags,
      ...(location ? { location } : {}),
      cards: await Promise.all(
        item.cards.map(async (card) => ({
          title: card.title,
          fields: await Promise.all(card.fields.map((f) => fieldView(f, showSecrets))),
        })),
      ),
      notes: item.notes,
      created: item.createdAt,
      updated: item.updatedAt,
    }
  }

  const noteView = (note: Note, tree: NoteTree) => ({
    id: note.id,
    kind: note.kind,
    title: note.title,
    path: [...ancestors(tree, note.id), note].map((n) => n.title || '…').join(' / '),
  })

  const withWarnings = <T extends object>(result: T, warnings: string[]) =>
    warnings.length ? { ...result, warnings } : result

  // --- building accounts -------------------------------------------------------

  /** Label → role and type, the way smart paste reads a "Label: value" line. */
  const classify = (label: string, value: string) => {
    const parsed = parsePaste(JSON.stringify({ [label]: value })).entries[0]?.values[0]
    const type: FieldType = parsed?.type ?? (parsed?.role ? ROLE_DEFAULTS[parsed.role].type : 'text')
    return { role: parsed?.role, type }
  }

  const fieldType = (input: FieldInput, guessed: FieldType): FieldType => {
    if (SECRET_TYPES.has(guessed)) return guessed
    if (input.secret || SECRET_LABEL.test(input.label)) return 'password'
    if (guessed === 'text' && input.value.includes('\n')) return 'multiline'
    return guessed
  }

  /** A structured account → the same parsed shape smart paste produces, so templates and roles apply. */
  const toEntry = (account: AccountInput): ParsedEntry => {
    const seen = new Map<string, number>()
    const record: Record<string, string> = {}
    for (const f of account.fields) {
      if (!f.label.trim() || !f.value) continue
      const n = (seen.get(norm(f.label)) ?? 0) + 1
      seen.set(norm(f.label), n)
      record[n === 1 ? f.label.trim() : `${f.label.trim()} ${n}`] = f.value
    }
    const parsed = Object.keys(record).length ? parsePaste(JSON.stringify(record)).entries[0] : undefined
    return parsed ?? { values: [], rest: '' }
  }

  const buildFromInput = (account: AccountInput, meta: VaultMeta) => {
    if (account.template && !getTemplate(account.template)) {
      throw new InputError(
        `Unknown template "${account.template}". Use one of: ${TEMPLATES.map((t) => t.id).join(', ')}.`,
      )
    }
    const entry = toEntry(account)
    if (entry.values.length === 0 && !account.notes?.trim() && !account.name?.trim()) {
      throw new InputError('An account needs at least one field with a value, a name, or notes.')
    }
    const card = entry.values.length ? entryToCard(entry, account.template ?? guessTemplate(entry), meta.locale) : null
    if (card) {
      const inputs = new Map(account.fields.map((f) => [norm(f.label), f]))
      for (const field of card.fields) {
        const input = inputs.get(norm(field.label))
        field.type = fieldType(input ?? { label: field.label, value: field.value }, field.type)
      }
    }
    const status = account.status ? resolveStatus(meta, account.status) : undefined
    return (item: Item) => {
      item.name = (account.name ?? guessName(entry)).trim()
      if (card?.fields.length) item.cards.push(card)
      item.notes = account.notes?.trim() ?? ''
      if (status) item.status = status
      if (account.tags) item.tags = cleanTags(account.tags)
    }
  }

  const buildFromText = (text: string, meta: VaultMeta) => {
    const { entries } = parsePaste(text)
    if (!entries.some((e) => e.values.length)) {
      throw new InputError(
        'No account details were recognised in this text, so nothing was saved. Read the text yourself and pass ' +
          'it as `accounts`, one entry per account, with a label for every value.',
      )
    }
    return entries.map((entry) => (item: Item) => {
      const card = entryToCard(entry, guessTemplate(entry), meta.locale)
      item.name = guessName(entry).trim()
      if (entry.values.length && card.fields.length) item.cards.push(card)
      item.notes = entry.rest
    })
  }

  // --- changing fields ---------------------------------------------------------

  const matchFields = (item: Item, label: string, cardTitle?: string) => {
    const cards = cardTitle ? item.cards.filter((c) => norm(c.title) === norm(cardTitle)) : item.cards
    return cards.flatMap((card) =>
      card.fields.filter((f) => norm(f.label) === norm(label)).map((field) => ({ card, field })),
    )
  }

  const ambiguous = (label: string, hits: Array<{ card: Card }>) =>
    new InputError(
      `"${label}" exists ${hits.length} times (in: ${hits.map((h) => h.card.title).join(', ')}). Nothing was ` +
        'changed. Say which one with `card`; if they are in the same card, change it in the app.',
    )

  const setField = (item: Item, input: FieldInput & { card?: string }, locale: string) => {
    const hits = matchFields(item, input.label, input.card)
    if (hits.length > 1) throw ambiguous(input.label, hits)
    const hit = hits[0]
    if (hit) {
      hit.field.value = input.value
      if (input.secret && !SECRET_TYPES.has(hit.field.type)) hit.field.type = 'password'
      return
    }
    let card = input.card ? item.cards.find((c) => norm(c.title) === norm(input.card!)) : item.cards[0]
    if (!card) {
      card = { ...createCard('custom', locale), fields: [] }
      if (input.card) card.title = input.card.trim()
      item.cards.push(card)
    }
    const { role, type } = classify(input.label, input.value)
    const taken = role && card.fields.some((f) => f.role === role)
    card.fields.push(
      createField({
        label: input.label.trim(),
        value: input.value,
        type: fieldType(input, type),
        role: taken ? undefined : role,
      }),
    )
  }

  const removeField = (item: Item, target: { label: string; card?: string }) => {
    const hits = matchFields(item, target.label, target.card)
    if (hits.length === 0) throw new InputError(`There is no field "${target.label}" to remove. Nothing was changed.`)
    if (hits.length > 1) throw ambiguous(target.label, hits)
    const { card, field } = hits[0]!
    card.fields = card.fields.filter((f) => f !== field)
  }

  // --- handlers ----------------------------------------------------------------

  return {
    /** Tells the handlers which assistant is connected, so a confirmation can name it. */
    setClient(name: string | undefined) {
      client = name
    },

    async overview() {
      const snap = await vault.snapshot()
      const locale = snap.meta.locale
      return {
        accounts: snap.items.length,
        pages: snap.notes.filter((n) => n.kind === 'page').length,
        language: locale,
        access: {
          passwordsAnd2fa: {
            full: 'full access: read, add, change and delete without asking',
            review: 'manual review: the user confirms every read, add, change and delete',
            deny: 'no access: every such operation is refused, and the user is not asked',
          }[await mode()],
          everythingElse: 'open: no confirmation needed',
          writing: access.writes ? 'enabled' : 'disabled (read only)',
          auditLog: 'every read of a secret and every change is recorded on the owner’s computer',
        },
        statuses: snap.meta.statuses.map((s) => ({ id: s.id, label: s.label })),
        templates: TEMPLATES.map((t) => ({
          id: t.id,
          name: pick(t.name, locale),
          fields: t.fields.map((f) => pick(f.label, locale)),
        })),
        notebooks: childrenOf(snap.tree, null).map((n) => ({ id: n.id, title: n.title })),
        ...(snap.unreadable.length ? { unreadableFiles: snap.unreadable } : {}),
      }
    },

    async searchAccounts(args: {
      query?: string
      status?: string
      tag?: string
      expiring_within_days?: number
      limit?: number
    }) {
      const snap = await vault.snapshot()
      const terms = norm(args.query ?? '')
        .split(/\s+/)
        .filter(Boolean)
      const status = args.status ? resolveStatus(snap.meta, args.status) : undefined
      const tag = args.tag ? norm(args.tag) : undefined
      const matches = snap.items.filter((item) => {
        if (status && item.status !== status) return false
        if (tag && !item.tags.some((t) => norm(t) === tag)) return false
        if (args.expiring_within_days !== undefined) {
          const soonest = expiries(item)[0]
          if (!soonest || soonest.daysLeft > args.expiring_within_days) return false
        }
        if (terms.length === 0) return true
        const hay = `${searchText(item)}\n${norm(statusLabel(snap.meta, item.status))}\n${norm(locationOf(snap.tree, item.id))}`
        return terms.every((t) => hay.includes(t))
      })
      const limit = Math.min(Math.max(args.limit ?? 30, 1), 100)
      return {
        total: matches.length,
        ...(matches.length > limit ? { showing: limit, hint: 'Narrow the query to see the rest.' } : {}),
        accounts: matches.slice(0, limit).map((item) => summary(item, snap)),
      }
    },

    async getAccount(args: { id: string; include_secrets?: boolean }) {
      const snap = await vault.snapshot()
      const item = findItem(snap.items, args.id)
      if (!hasSecrets(item)) return detail(item, snap, false)
      // Secrets are given out on request only: looking up an email must not put a password in the conversation.
      if (!args.include_secrets) {
        return {
          ...(await detail(item, snap, false)),
          secrets:
            'Not included. Call again with include_secrets: true when the task needs the password or the 2FA ' +
            'code; the user confirms it.',
        }
      }
      const summary = zh(snap.meta.locale)
        ? `读取 ${named(item)} 的密码和 2FA 验证码`
        : `Read the password and 2FA code of ${named(item)}`
      const refused = await permit(summary, snap.meta.locale)
      if (refused) return { ...(await detail(item, snap, false)), secrets: refused }
      audit({ action: 'read_secrets', account: item.displayId, name: item.name })
      return detail(item, snap, true)
    },

    async getTotpCodes(args: { id: string }) {
      const snap = await vault.snapshot()
      const item = findItem(snap.items, args.id)
      if (!item.cards.some((card) => card.fields.some((f) => f.type === 'totp' && f.value))) {
        throw new InputError(`${item.displayId} has no 2FA secret stored.`)
      }
      const summary = zh(snap.meta.locale) ? `读取 ${named(item)} 的 2FA 验证码` : `Read the 2FA code of ${named(item)}`
      const refused = await permit(summary, snap.meta.locale)
      if (refused) throw new InputError(refused)
      audit({ action: 'read_2fa_code', account: item.displayId, name: item.name })
      const codes = []
      for (const card of item.cards) {
        for (const field of card.fields) {
          if (field.type !== 'totp' || !field.value) continue
          const code = await totp(field.value)
          codes.push({
            card: card.title,
            label: field.label,
            ...(code ? { code: code.code, validForSeconds: code.remaining } : { error: 'Not a valid 2FA secret.' }),
          })
        }
      }
      return { id: item.displayId, name: item.name, codes }
    },

    async addAccounts(args: {
      text?: string
      accounts?: AccountInput[]
      status?: string
      tags?: string[]
      list_id?: string
    }) {
      const before = await vault.snapshot()
      const hasText = Boolean(args.text?.trim())
      const hasAccounts = Boolean(args.accounts?.length)
      if (hasText === hasAccounts) throw new InputError('Pass either `text` or `accounts` (one of them, not both).')
      const builders = hasText
        ? buildFromText(args.text!, before.meta)
        : args.accounts!.map((a) => buildFromInput(a, before.meta))
      const status = args.status ? resolveStatus(before.meta, args.status) : undefined
      const tags = args.tags ? cleanTags(args.tags) : undefined

      // Built once on scratch items to see what would be saved. Nothing is written before the user has agreed.
      const preview = builders.map((build) => {
        const item = createItem({ seq: 0 })
        build(item)
        return item
      })
      const withSecrets = preview.filter(hasSecrets)
      if (withSecrets.length) {
        const names = withSecrets.map((i) => i.name || '…')
        const list = `${names.slice(0, 5).join(', ')}${names.length > 5 ? ' …' : ''}`
        const summary = zh(before.meta.locale)
          ? `保存 ${withSecrets.length} 个带密码或 2FA 的新账号：${list}`
          : `Save ${withSecrets.length} new account(s) with a password or 2FA: ${list}`
        const refused = await permit(summary, before.meta.locale)
        if (refused) throw new InputError(refused)
      }

      const { value: created, warnings } = await vault.createItems(
        builders.map((build) => (item: Item) => {
          if (status) item.status = status
          build(item)
          if (tags?.length) item.tags = cleanTags([...item.tags, ...tags])
        }),
        args.list_id,
      )
      for (const item of created) audit({ action: 'add', account: item.displayId, name: item.name })
      const snap = vault.cached()
      return withWarnings(
        {
          created: created.length,
          // Secrets are not echoed back; the labels show where each value went.
          accounts: await Promise.all(created.map((item) => detail(item, snap, false))),
          check:
            'Compare each account with what the user gave you. If a value landed under the wrong label or in ' +
            'notes, fix it with update_account.',
        },
        warnings,
      )
    },

    async updateAccount(args: {
      id: string
      name?: string
      status?: string
      tags?: string[]
      notes?: string
      append_notes?: string
      fields?: Array<FieldInput & { card?: string }>
      remove_fields?: Array<{ label: string; card?: string }>
      list_id?: string | null
    }) {
      const before = await vault.snapshot()
      const target = findItem(before.items, args.id)
      const change = (draft: Item, snap: Snapshot) => {
        if (args.name !== undefined) draft.name = args.name.trim()
        if (args.status !== undefined) draft.status = resolveStatus(snap.meta, args.status)
        if (args.tags !== undefined) draft.tags = cleanTags(args.tags)
        if (args.notes !== undefined) draft.notes = args.notes
        if (args.append_notes?.trim()) {
          draft.notes = draft.notes.trim()
            ? `${draft.notes.trim()}\n\n${args.append_notes.trim()}`
            : args.append_notes.trim()
        }
        for (const field of args.remove_fields ?? []) removeField(draft, field)
        for (const field of args.fields ?? []) setField(draft, field, snap.meta.locale)
        if (args.list_id === null || args.list_id === '') delete draft.location
        else if (args.list_id !== undefined && draft.location?.parentId !== args.list_id) {
          draft.location = vault.locationIn(snap, args.list_id, draft.id)
        }
      }

      // Tried on a copy first: a change to the status or the notes goes straight through, one that touches a
      // password or 2FA waits for the user. A request that cannot be carried out fails here, before any question.
      const preview = structuredClone(target)
      change(preview, before)
      if (secretsOf(preview) !== secretsOf(target)) {
        const summary = zh(before.meta.locale)
          ? `修改 ${named(target)} 的密码或 2FA（修改前的版本会保留在 history/）`
          : `Change the password or 2FA of ${named(target)} (the version before it is kept in history/)`
        const refused = await permit(summary, before.meta.locale)
        if (refused) throw new InputError(refused)
      }

      const { value: item, warnings } = await vault.updateItem(target.id, change)
      const changed = Object.keys(args).filter((k) => k !== 'id' && args[k as keyof typeof args] !== undefined)
      audit({ action: 'update', account: item.displayId, name: item.name, detail: changed.join(', ') })
      const snap = vault.cached()
      return withWarnings(
        {
          saved: true,
          previousVersion: 'kept in history/ and can be restored',
          account: await detail(item, snap, false),
        },
        warnings,
      )
    },

    async deleteAccount(args: { id: string }) {
      const before = await vault.snapshot()
      const target = findItem(before.items, args.id)
      if (hasSecrets(target)) {
        const summary = zh(before.meta.locale)
          ? `删除 ${named(target)}（会移入 trash/，可以恢复）`
          : `Delete ${named(target)} (it moves to trash/ and can be restored)`
        const refused = await permit(summary, before.meta.locale)
        if (refused) throw new InputError(refused)
      }
      const { value: item, warnings } = await vault.deleteItem(target.id)
      audit({ action: 'delete', account: item.displayId, name: item.name })
      return withWarnings(
        {
          deleted: item.displayId,
          name: item.name,
          recoverable: `A full copy is in trash/${item.id}.json. Importing that file in the app restores the account.`,
        },
        warnings,
      )
    },

    async listNotes() {
      const { tree } = await vault.snapshot()
      const lines: string[] = []
      const walk = (parentId: string | null, depth: number) => {
        const kids = childrenOf(tree, parentId)
        const accounts = kids.filter((n) => n.kind === 'account').length
        for (const n of kids) {
          if (n.kind === 'account') continue
          const inside = n.kind === 'accountList' ? childrenOf(tree, n.id).length : 0
          const count = n.kind === 'accountList' ? ` (${inside} accounts)` : ''
          lines.push(`${'  '.repeat(depth)}- ${n.kind} "${n.title}" id=${n.id}${count}`)
          if (n.kind !== 'accountList') walk(n.id, depth + 1)
        }
        if (accounts) {
          const count = accounts === 1 ? '1 account' : `${accounts} accounts`
          lines.push(`${'  '.repeat(depth)}- (${count} filed here directly)`)
        }
      }
      walk(null, 0)
      return lines.length
        ? lines.join('\n')
        : 'There are no notebooks yet. Create one with create_note (kind "notebook"), then a section, then pages.'
    },

    async searchNotes(args: { query: string; limit?: number }) {
      const { tree, notes } = await vault.snapshot()
      const terms = norm(args.query).split(/\s+/).filter(Boolean)
      if (terms.length === 0) throw new InputError('Give at least one word to search for.')
      const matches = notes.filter((n) => {
        const hay = noteSearchText(n)
        return terms.every((t) => hay.includes(t))
      })
      const limit = Math.min(Math.max(args.limit ?? 20, 1), 50)
      return {
        total: matches.length,
        notes: matches.slice(0, limit).map((n) => ({ ...noteView(n, tree), ...snippet(n, terms[0]!) })),
      }
    },

    async readPage(args: { id: string }) {
      const { tree } = await vault.snapshot()
      const note = tree.byId.get(args.id)
      if (!note || note.kind === 'account') throw new InputError(`There is no note with id ${args.id}. Use list_notes.`)
      if (note.kind !== 'page') {
        return {
          ...noteView(note, tree),
          contains: childrenOf(tree, note.id).map((n) => ({ id: n.id, kind: n.kind, title: n.title })),
        }
      }
      return {
        ...noteView(note, tree),
        updated: note.updatedAt,
        subpages: childrenOf(tree, note.id).map((n) => ({ id: n.id, title: n.title })),
        markdown: docToMarkdown(note.content),
      }
    },

    async createNote(args: {
      kind: 'notebook' | 'section' | 'page' | 'account_list'
      title: string
      parent_id?: string
      markdown?: string
    }) {
      if (args.markdown !== undefined && args.kind !== 'page') throw new InputError('Only pages have a body.')
      const { value: note, warnings } = await vault.createNote({
        kind: args.kind === 'account_list' ? 'accountList' : args.kind,
        parentId: args.parent_id ?? null,
        title: args.title.trim(),
        content: args.markdown !== undefined ? markdownToDoc(args.markdown) : undefined,
      })
      audit({ action: 'note_create', name: note.title, detail: note.kind })
      const { tree } = vault.cached()
      return withWarnings({ created: noteView(note, tree) }, warnings)
    },

    async updatePage(args: { id: string; title?: string; markdown?: string; mode?: 'append' | 'replace' }) {
      const { value: note, warnings } = await vault.updateNote(args.id, (draft) => {
        if (args.title !== undefined) draft.title = args.title.trim()
        if (args.markdown === undefined) return
        if (draft.kind !== 'page') throw new InputError(`Only pages have a body; ${args.id} is a ${draft.kind}.`)
        if (args.mode === 'replace') {
          draft.content = markdownToDoc(args.markdown)
          return
        }
        const existing = ((draft.content?.content ?? []) as PMNode[]).filter((n, i, all) => !isEmptyTail(n, i, all))
        draft.content = { ...draft.content, type: 'doc', content: [...existing, ...markdownToBlocks(args.markdown)] }
      })
      audit({
        action: 'note_update',
        name: note.title,
        detail: args.markdown === undefined ? 'title' : (args.mode ?? 'append'),
      })
      const { tree } = vault.cached()
      return withWarnings(
        { saved: true, previousVersion: 'kept in history/ and can be restored', note: noteView(note, tree) },
        warnings,
      )
    },
  }
}

export type Handlers = ReturnType<typeof createHandlers>

function cleanTags(tags: string[]) {
  return [...new Set(tags.map((t) => t.trim()).filter(Boolean))]
}

function clip(text: string, max: number) {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

/** The empty paragraphs the editor leaves at the end of a page, which would otherwise sit above appended text. */
function isEmptyTail(node: PMNode, index: number, all: PMNode[]) {
  const empty = (n: PMNode) => n.type === 'paragraph' && !n.content?.length
  return empty(node) && all.slice(index).every(empty)
}

function snippet(note: Note, term: string) {
  const text = docToText(note.content)
  const at = text.toLowerCase().indexOf(term)
  if (at === -1) return {}
  const start = Math.max(0, at - 60)
  return { snippet: `${start > 0 ? '…' : ''}${clip(text.slice(start, at + 140), 200)}` }
}
