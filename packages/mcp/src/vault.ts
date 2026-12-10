import {
  ancestors,
  buildTree,
  createItem,
  createNote,
  FormatError,
  formatDisplayId,
  type Item,
  MAX_PAGE_DEPTH,
  type Note,
  type NoteDoc,
  type NoteTree,
  orderAtEnd,
  orderBetween,
  pageDepth,
  paths,
  type RemoteItem,
  type RemoteNote,
  type StoredNoteKind,
  serialize,
  UnsupportedVersionError,
  type VaultMeta,
  VaultRemote,
} from '@aicialnote/core'
import { ConflictError, type FileMeta, type StorageAdapter } from '@aicialnote/storage'

/** The folder holds no vault.json, so it is not (yet) an AicialNote vault. */
export class VaultMissingError extends Error {
  constructor() {
    super('No AicialNote vault here: vault.json is missing.')
    this.name = 'VaultMissingError'
  }
}

/** The caller asked for something that can't be done as asked. The message is written for the assistant. */
export class InputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InputError'
  }
}

export interface Snapshot {
  meta: VaultMeta
  /** Sorted by display id. */
  items: Item[]
  notes: Note[]
  /** Notes and placed accounts as one tree. */
  tree: NoteTree
  /** Files that are damaged or were edited by hand into something unreadable. They are never written. */
  unreadable: string[]
}

export interface WriteResult<T> {
  value: T
  /** Things that went wrong without endangering the data, such as a readable copy that could not be written. */
  warnings: string[]
}

const RETRIES = 4
/** An empty listing is taken at its word only while at most this many files are known (see `sync`). */
const EMPTY_LISTING_TRUST = 3

/**
 * The vault as the MCP tools use it: every call first brings the in-memory copy up to date with the folder, and
 * every write goes through `VaultRemote`, so the rules of the web app hold here too.
 *
 * - An overwritten file's previous content is copied to history/ first.
 * - A delete writes trash/ before the file goes away.
 * - Writes are conditional on the etag that was read. When another device got there first, the change is applied
 *   again on top of the newer content instead of replacing it.
 * - Files written by a newer app version are never touched: reading them throws, and nothing is written after that.
 */
export class Vault {
  readonly remote: VaultRemote
  private items = new Map<string, RemoteItem>()
  private notes = new Map<string, RemoteNote>()
  private meta: VaultMeta | undefined
  private unreadable = new Set<string>()
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    storage: StorageAdapter,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.remote = new VaultRemote(storage)
  }

  /** One call at a time: two tool calls must not interleave their reads and writes. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => {})
    return run
  }

  /** Resolves once the call in progress, if any, has finished. Used to let a write complete before exiting. */
  idle(): Promise<void> {
    return this.queue.then(() => {})
  }

  // --- reading -----------------------------------------------------------------

  snapshot(): Promise<Snapshot> {
    return this.exclusive(() => this.refresh())
  }

  private async refresh(): Promise<Snapshot> {
    const loaded = await this.remote.loadMeta()
    if (!loaded) throw new VaultMissingError()
    this.meta = loaded.meta

    const [itemFiles, noteFiles] = await Promise.all([this.remote.listItems(), this.remote.listNotes()])
    const unreadable = new Set<string>()
    await this.sync(itemFiles, this.items, (id) => this.remote.readItem(id), unreadable)
    await this.sync(noteFiles, this.notes, (id) => this.remote.readNote(id), unreadable)
    this.unreadable = unreadable
    return this.view()
  }

  /** Re-reads the files whose etag changed and forgets the ones that are gone. */
  private async sync<T extends { etag: string }>(
    files: Array<FileMeta & { id: string }>,
    cache: Map<string, T>,
    read: (id: string) => Promise<T | null>,
    unreadable: Set<string>,
  ) {
    // Drives sometimes answer a listing with nothing at all. Believing that would make every account vanish
    // from search, and an assistant would then save them again. The web app's sync ignores it the same way.
    if (files.length === 0 && cache.size > EMPTY_LISTING_TRUST) return
    const listed = new Set(files.map((f) => f.id))
    for (const id of [...cache.keys()]) if (!listed.has(id)) cache.delete(id)
    const changed = files.filter((f) => cache.get(f.id)?.etag !== f.etag)
    await pool(changed, 8, async (f) => {
      try {
        const fresh = await read(f.id)
        if (fresh) cache.set(f.id, fresh)
        else cache.delete(f.id)
      } catch (err) {
        if (err instanceof UnsupportedVersionError || !(err instanceof FormatError)) throw err
        cache.delete(f.id)
        unreadable.add(f.path)
      }
    })
  }

  /** The vault as of the last read or write by this process, without touching the drive again. */
  cached(): Snapshot {
    return this.view()
  }

  private view(): Snapshot {
    if (!this.meta) throw new VaultMissingError()
    const items = [...this.items.values()].map((r) => r.item).sort(byDisplayId)
    const notes = [...this.notes.values()].map((r) => r.note)
    return { meta: this.meta, items, notes, tree: buildTree(notes, items), unreadable: [...this.unreadable].sort() }
  }

  // --- accounts ----------------------------------------------------------------

  /**
   * Creates one item per builder. Display ids are reserved in vault.json first, so a failure halfway leaves a gap
   * in the numbering and never two items with the same id.
   */
  createItems(builders: Array<(item: Item) => void>, parentId?: string): Promise<WriteResult<Item[]>> {
    return this.exclusive(async () => {
      const before = await this.refresh()
      if (builders.length === 0) return { value: [], warnings: [] }
      let order = parentId ? orderAtEnd(before.tree, this.accountParent(before.tree, parentId)) : null

      const first = await this.reserveSeq(builders.length, before.items)
      const warnings: string[] = []
      const created: Item[] = []
      for (const [i, build] of builders.entries()) {
        const item = createItem({ seq: first + i, now: this.now() })
        build(item)
        if (parentId && order) {
          item.location = { parentId, order }
          order = orderBetween(order, null)
        }
        const etag = await this.remote.writeItem(item, { etag: null })
        this.items.set(item.id, { item, etag, text: serialize(item) })
        created.push(item)
        await this.readable(warnings, () => this.remote.writeReadable(item, before.meta))
      }
      await this.derived(warnings)
      return { value: created, warnings }
    })
  }

  /**
   * Applies `change` to the newest version of the item. When another device writes in between, the change is
   * applied again to what that device wrote, so neither edit is lost.
   */
  updateItem(id: string, change: (item: Item, snapshot: Snapshot) => void): Promise<WriteResult<Item>> {
    return this.exclusive(async () => {
      const snapshot = await this.refresh()
      for (let attempt = 0; attempt < RETRIES; attempt++) {
        const current = await this.remote.readItem(id)
        if (!current) throw new InputError(`Account ${id} no longer exists.`)
        const next = structuredClone(current.item)
        change(next, snapshot)
        if (serialize(next) === serialize(current.item)) return { value: current.item, warnings: [] }
        next.updatedAt = this.now().toISOString()
        let etag: string
        try {
          etag = await this.remote.writeItem(next, { etag: current.etag, previous: current.text })
        } catch (err) {
          if (err instanceof ConflictError) continue
          throw err
        }
        this.items.set(id, { item: next, etag, text: serialize(next) })
        const warnings: string[] = []
        await this.readable(warnings, () =>
          this.remote.writeReadable(next, snapshot.meta, paths.readable(current.item)),
        )
        await this.derived(warnings)
        return { value: next, warnings }
      }
      throw new Error(`Account ${id} keeps changing on another device. Nothing was written; try again.`)
    })
  }

  /** Moves the item to trash/. It can be restored from there (import the trash file in the app). */
  deleteItem(id: string): Promise<WriteResult<Item>> {
    return this.exclusive(async () => {
      await this.refresh()
      const current = await this.remote.readItem(id)
      if (!current) throw new InputError(`Account ${id} no longer exists.`)
      await this.remote.trashItem(current.item)
      this.items.delete(id)
      const warnings: string[] = []
      await this.readable(warnings, () => this.remote.removeReadable(paths.readable(current.item)))
      await this.derived(warnings)
      return { value: current.item, warnings }
    })
  }

  /** Checks that accounts may be filed under this node and returns its id. */
  private accountParent(tree: NoteTree, parentId: string): string {
    const parent = tree.byId.get(parentId)
    if (parent?.kind !== 'section' && parent?.kind !== 'accountList') {
      throw new InputError(`Accounts can only be filed in a section or an account list; ${parentId} is neither.`)
    }
    return parentId
  }

  /** Where an account would go as the last entry of a section or account list. */
  locationIn(snapshot: Snapshot, parentId: string, itemId: string): NonNullable<Item['location']> {
    this.accountParent(snapshot.tree, parentId)
    const siblings = (snapshot.tree.children.get(parentId) ?? []).filter((n) => n.id !== itemId)
    return { parentId, order: orderBetween(siblings.at(-1)?.order, null) }
  }

  /**
   * Takes `count` display numbers out of vault.json. The write is conditional, so two writers never get the same
   * numbers. Numbers already used by an item are skipped even when vault.json lags behind.
   */
  private async reserveSeq(count: number, items: Item[]): Promise<number> {
    let used = 0
    for (const item of items) {
      const m = item.displayId.match(/^ID-(\d+)$/)
      if (m) used = Math.max(used, Number(m[1]))
    }
    for (let attempt = 0; attempt < RETRIES; attempt++) {
      const loaded = await this.remote.loadMeta()
      if (!loaded) throw new VaultMissingError()
      const first = Math.max(loaded.meta.nextSeq, used + 1)
      const meta = { ...loaded.meta, nextSeq: first + count }
      try {
        await this.remote.saveMeta(meta, loaded.etag)
      } catch (err) {
        if (err instanceof ConflictError) continue
        throw err
      }
      this.meta = meta
      return first
    }
    throw new Error('vault.json keeps changing on another device. Nothing was written; try again.')
  }

  // --- notes -------------------------------------------------------------------

  createNote(input: {
    kind: StoredNoteKind
    parentId: string | null
    title: string
    content?: NoteDoc
  }): Promise<WriteResult<Note>> {
    return this.exclusive(async () => {
      const { tree, meta } = await this.refresh()
      const parent = input.parentId ? tree.byId.get(input.parentId) : undefined
      if (input.parentId && !parent) throw new InputError(`There is no note with id ${input.parentId}.`)
      const allowed: Record<StoredNoteKind, boolean> = {
        notebook: !parent,
        section: parent?.kind === 'notebook',
        page: parent?.kind === 'section' || parent?.kind === 'page',
        accountList: parent?.kind === 'section',
      }
      if (!allowed[input.kind]) {
        throw new InputError(
          'A notebook has no parent, a section goes in a notebook, a page goes in a section or under another ' +
            'page, and an account list goes in a section.',
        )
      }
      if (input.kind === 'page' && parent && pageDepth(tree, parent.id) + 1 > MAX_PAGE_DEPTH) {
        throw new InputError(`Pages nest at most ${MAX_PAGE_DEPTH} levels deep.`)
      }
      const note = createNote({
        kind: input.kind,
        parentId: parent?.id ?? null,
        order: orderAtEnd(tree, parent?.id ?? null),
        title: input.title,
        content: input.content,
        now: this.now(),
      })
      const etag = await this.remote.writeNote(note, { etag: null })
      this.notes.set(note.id, { note, etag, text: serialize(note) })
      const warnings: string[] = []
      if (note.kind === 'page') {
        const crumbs = [...(parent ? ancestors(tree, parent.id) : []), ...(parent ? [parent] : [])].map((n) => n.title)
        await this.readable(warnings, () => this.remote.writeNoteReadable(note, crumbs, meta.locale))
      }
      return { value: note, warnings }
    })
  }

  /** Same rules as `updateItem`: applied to the newest version, the replaced version goes to history/. */
  updateNote(id: string, change: (note: Note) => void): Promise<WriteResult<Note>> {
    return this.exclusive(async () => {
      const { tree, meta } = await this.refresh()
      for (let attempt = 0; attempt < RETRIES; attempt++) {
        const current = await this.remote.readNote(id)
        if (!current) throw new InputError(`There is no note with id ${id}.`)
        const next = structuredClone(current.note)
        change(next)
        if (serialize(next) === serialize(current.note)) return { value: current.note, warnings: [] }
        next.updatedAt = this.now().toISOString()
        let etag: string
        try {
          etag = await this.remote.writeNote(next, { etag: current.etag, previous: current.text })
        } catch (err) {
          if (err instanceof ConflictError) continue
          throw err
        }
        this.notes.set(id, { note: next, etag, text: serialize(next) })
        const warnings: string[] = []
        if (next.kind === 'page') {
          const crumbs = ancestors(tree, id).map((n) => n.title)
          await this.readable(warnings, () =>
            this.remote.writeNoteReadable(next, crumbs, meta.locale, paths.readableNote(current.note, meta.locale)),
          )
        }
        return { value: next, warnings }
      }
      throw new Error(`Note ${id} keeps changing on another device. Nothing was written; try again.`)
    })
  }

  // --- derived files -----------------------------------------------------------

  /** The Markdown copies are a convenience. A failure there must never fail the write of the real data. */
  private async readable(warnings: string[], write: () => Promise<unknown>) {
    try {
      await write()
    } catch (err) {
      warnings.push(`The readable copy was not updated: ${message(err)}`)
    }
  }

  private async derived(warnings: string[]) {
    try {
      const { items, meta } = this.view()
      await this.remote.writeDerived(items, meta)
    } catch (err) {
      warnings.push(`index.json and the CSV overview were not updated: ${message(err)}`)
    }
  }
}

/** Finds an account by display id ("ID-0012", "id-12", "12") or by its internal id. */
export function findItem(items: Item[], ref: string): Item {
  const wanted = ref.trim()
  const byUid = items.find((i) => i.id === wanted)
  if (byUid) return byUid
  const num = wanted.match(/^(?:ID-?)?0*(\d+)$/i)
  const displayId = num ? formatDisplayId(Number(num[1])) : wanted.toUpperCase()
  const matches = items.filter((i) => i.displayId.toUpperCase() === displayId)
  if (matches.length === 1) return matches[0]!
  if (matches.length > 1) {
    throw new InputError(
      `${matches.length} accounts share the id ${displayId}. Use the internal id instead: ` +
        matches.map((i) => `${i.id} (${i.name || 'unnamed'})`).join(', '),
    )
  }
  throw new InputError(`There is no account with id ${ref}. Use search_accounts to find it.`)
}

function byDisplayId(a: Item, b: Item) {
  return a.displayId.localeCompare(b.displayId) || (a.id < b.id ? -1 : 1)
}

function message(err: unknown) {
  return err instanceof Error ? err.message : String(err)
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  let i = 0
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]!)
  })
  await Promise.all(workers)
}
