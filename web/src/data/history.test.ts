import 'fake-indexeddb/auto'
import { VaultRemote } from '@aicialnote/core'
import { MemoryAdapter } from '@aicialnote/storage'
import { describe, expect, it } from 'vitest'
import { VaultDB } from './db'
import { ensureLocalMeta, SyncEngine } from './sync'
import { createActions } from './vault'

let n = 0
async function setup() {
  const db = new VaultDB(`history-${++n}`)
  await ensureLocalMeta(db, 'en')
  // Never started: these tests are about the local cache and the outbox, not the drive.
  const engine = new SyncEngine(db, new VaultRemote(new MemoryAdapter()))
  const actions = createActions(db, engine)
  return { db, actions, history: actions.history }
}

describe('undo and redo', () => {
  it('steps back and forth through edits, newest first', async () => {
    const { db, actions } = await setup()
    const [item] = await actions.createItems([(d) => void (d.name = 'one')])
    await actions.updateItem(item!.id, (d) => void (d.name = 'two'))
    await actions.updateItem(item!.id, (d) => void (d.name = 'three'))
    const name = async () => (await db.items.get(item!.id))?.name

    await actions.undo()
    expect(await name()).toBe('two')
    await actions.undo()
    expect(await name()).toBe('one')
    await actions.redo()
    expect(await name()).toBe('two')
    // undoing the creation deletes it, through the outbox (so it reaches trash/)
    await actions.undo()
    await actions.undo()
    expect(await db.items.get(item!.id)).toBeUndefined()
    expect((await db.outbox.toArray()).some((o) => o.key === `item:${item!.id}` && o.op === 'delete')).toBe(true)
    await actions.redo()
    expect(await name()).toBe('one')
  })

  it('brings a deleted ID back, and a new change clears what could be redone', async () => {
    const { db, actions, history } = await setup()
    const [item] = await actions.createItems([(d) => void (d.name = 'kept')])
    await actions.deleteItem(item!.id)
    await actions.undo()
    expect((await db.items.get(item!.id))?.name).toBe('kept')
    expect(history.canRedo()).toBe(true)
    await actions.updateItem(item!.id, (d) => void (d.name = 'new'))
    expect(history.canRedo()).toBe(false)
  })

  it('undoes a batch as one step', async () => {
    const { db, actions } = await setup()
    const items = await actions.createItems([(d) => void (d.status = 'active'), (d) => void (d.status = 'active')])
    await actions.batch(async (a) => {
      for (const i of items) await a.updateItem(i.id, (d) => void (d.status = 'banned'))
    })
    const statuses = async () => (await db.items.bulkGet(items.map((i) => i.id))).map((i) => i?.status)
    expect(await statuses()).toEqual(['banned', 'banned'])
    const outcome = await actions.undo()
    expect(outcome?.applied).toHaveLength(2)
    expect(await statuses()).toEqual(['active', 'active'])
  })

  it('joins a burst of typing into one step', async () => {
    const { db, actions } = await setup()
    const [item] = await actions.createItems([() => {}])
    for (const text of ['a', 'ab', 'abc'])
      await actions.updateItem(item!.id, (d) => void (d.notes = text), { typing: true })
    await actions.undo()
    expect((await db.items.get(item!.id))?.notes).toBe('')
  })

  it('skips a record changed elsewhere since, instead of overwriting it', async () => {
    const { db, actions } = await setup()
    const [item] = await actions.createItems([(d) => void (d.name = 'mine')])
    await actions.updateItem(item!.id, (d) => void (d.name = 'edited'))
    // another device's version arrives through sync, not through an action
    const pulled = { ...(await db.items.get(item!.id))!, name: 'theirs', updatedAt: '2099-01-01T00:00:00.000Z' }
    await db.items.put(pulled)
    const outcome = await actions.undo()
    expect(outcome?.skipped).toHaveLength(1)
    expect((await db.items.get(item!.id))?.name).toBe('theirs')
  })

  it('undoes deleting a section, putting its pages back and refiling its accounts', async () => {
    const { db, actions } = await setup()
    const nb = await actions.createNote({ kind: 'notebook', parentId: null, order: 'a0', title: 'N' })
    const sec = await actions.createNote({ kind: 'section', parentId: nb.id, order: 'a0', title: 'S' })
    const page = await actions.createNote({ kind: 'page', parentId: sec.id, order: 'a0', title: 'P' })
    const [acct] = await actions.createItems([(d) => void (d.location = { parentId: sec.id, order: 'a1' })])
    await actions.deleteNote(sec.id)
    expect(await db.notes.get(page.id)).toBeUndefined()
    expect((await db.items.get(acct!.id))?.location).toBeUndefined()
    await actions.undo()
    expect((await db.notes.get(page.id))?.title).toBe('P')
    expect((await db.items.get(acct!.id))?.location?.parentId).toBe(sec.id)
  })

  it('keeps at most 100 steps', async () => {
    const { actions, history } = await setup()
    const [item] = await actions.createItems([() => {}])
    for (let i = 0; i < 120; i++) await actions.updateItem(item!.id, (d) => void (d.name = `v${i}`))
    let steps = 0
    while (history.canUndo()) {
      await actions.undo()
      steps++
    }
    expect(steps).toBe(100)
  })
})
