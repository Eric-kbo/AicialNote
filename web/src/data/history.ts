import type { Item, Note } from '@aicialnote/core'

/**
 * Undo / redo for this tab (decisions D18). Every action records the records it wrote, as they were before and
 * after; one user action (or one bulk operation) is one step. Undo writes the "before" back as a normal edit, so it
 * syncs, leaves a history/ copy and goes to trash/ like any other change. Nothing here is persisted: a reload starts
 * a new history.
 */

export type RecordKind = 'item' | 'note'
export type HistoryRecord = Item | Note

export interface Change {
  kind: RecordKind
  id: string
  /** Null: the record didn't exist (it was created). */
  before: HistoryRecord | null
  /** Null: the record was deleted. */
  after: HistoryRecord | null
}

export interface Step {
  id: number
  changes: Map<string, Change>
  /** Set for a step of typing into one record; the next save of it within a few seconds joins the step. */
  typing?: string
  at: number
}

export type Recorder = (kind: RecordKind, id: string, before: HistoryRecord | null, after: HistoryRecord | null) => void

const LIMIT = 100
const TYPING_WINDOW = 5000

const copy = <T>(r: T): T => (r === null ? r : structuredClone(r))

/** Same version of a record: what undo expects to find before it writes. */
export function sameVersion(a: HistoryRecord | null | undefined, b: HistoryRecord | null | undefined) {
  return (a?.updatedAt ?? null) === (b?.updatedAt ?? null)
}

export class UndoHistory {
  private undos: Step[] = []
  private redos: Step[] = []
  private seq = 0
  private version = 0
  private listeners = new Set<() => void>()

  /** For useSyncExternalStore. */
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  getVersion = () => this.version
  canUndo = () => this.undos.length > 0
  canRedo = () => this.redos.length > 0

  private changed() {
    this.version++
    for (const l of this.listeners) l()
  }

  open(): Step {
    return { id: ++this.seq, changes: new Map(), at: Date.now() }
  }

  recorder(step: Step): Recorder {
    return (kind, id, before, after) => {
      const key = `${kind}:${id}`
      const known = step.changes.get(key)
      if (known) known.after = copy(after)
      else step.changes.set(key, { kind, id, before: copy(before), after: copy(after) })
    }
  }

  /** Ends a step. A step that changed nothing is dropped; a new step clears what could be redone. */
  commit(step: Step, opts: { typing?: boolean } = {}) {
    for (const [key, c] of step.changes) if (c.before === null && c.after === null) step.changes.delete(key)
    if (!step.changes.size) return
    const only = step.changes.size === 1 ? [...step.changes.keys()][0] : undefined
    const top = this.undos.at(-1)
    if (opts.typing && only && top?.typing === only && Date.now() - top.at < TYPING_WINDOW && !this.redos.length) {
      top.changes.get(only)!.after = step.changes.get(only)!.after
      top.at = Date.now()
      return this.changed()
    }
    if (opts.typing && only) step.typing = only
    this.undos.push(step)
    if (this.undos.length > LIMIT) this.undos.shift()
    this.redos = []
    this.changed()
  }

  takeUndo(): Step | undefined {
    const step = this.undos.pop()
    if (step) this.changed()
    return step
  }
  takeRedo(): Step | undefined {
    const step = this.redos.pop()
    if (step) this.changed()
    return step
  }
  /** After an undo: the step can be redone. Its typing run is over. */
  pushRedo(step: Step) {
    step.typing = undefined
    this.redos.push(step)
    this.changed()
  }
  pushUndo(step: Step) {
    step.typing = undefined
    this.undos.push(step)
    this.changed()
  }

  /**
   * An undo (or redo) wrote a record as a new version. The next step it reaches for that record expects the version
   * the record had; from now on it expects the one just written. Without this, a second Ctrl+Z on the same ID
   * would find "a different version" and skip.
   */
  relink(key: string, was: HistoryRecord | null, written: HistoryRecord | null, side: 'before' | 'after') {
    const stack = side === 'before' ? this.undos : this.redos
    const field = side === 'before' ? 'after' : 'before'
    for (let i = stack.length - 1; i >= 0; i--) {
      const c = stack[i]!.changes.get(key)
      if (!c) continue
      if (sameVersion(c[field], was)) c[field] = copy(written)
      return
    }
  }

  /** The most recent step, so an "Undo" button in a toast can undo exactly the action it reports. */
  lastId(): number | undefined {
    return this.undos.at(-1)?.id
  }
  /** Takes a step out of the undo list wherever it is. */
  take(id: number): Step | undefined {
    const i = this.undos.findIndex((s) => s.id === id)
    if (i < 0) return undefined
    const [step] = this.undos.splice(i, 1)
    this.changed()
    return step
  }
  isTop(id: number) {
    return this.undos.at(-1)?.id === id
  }
}
