import { type Item, type Note, primaryValue } from '@aicialnote/core'
import { useNavigate, useRouter } from '@tanstack/react-router'
import { Redo2, Undo2 } from 'lucide-react'
import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { Change } from '../data/history'
import { type UndoOutcome, useVault } from '../data/vault'
import { useI18n } from '../i18n'
import { isEditableTarget, isMac, modKey } from '../lib/utils'
import { markGone, unmarkGone } from './notes/gone'
import { IconButton } from './ui/button'
import { toast } from './ui/toast'

/**
 * Undo / redo for the whole app (decisions D18), with a toast that says what changed. When the step removes what is
 * open (undoing "new ID"), the app leaves it rather than showing "not found". It doesn't re-render when the history
 * changes, so every row can use it.
 */
export function useUndo() {
  const { actions } = useVault()
  const { t } = useI18n()
  const navigate = useNavigate()
  const router = useRouter()

  const nameOf = (c: Change) => {
    const r = c.after ?? c.before
    if (!r) return ''
    if (c.kind === 'item') {
      const item = r as Item
      return item.name || primaryValue(item) || item.displayId
    }
    return (r as Note).title || t('nb.untitledPage')
  }

  const report = (outcome: UndoOutcome | null) => {
    if (!outcome) return
    const { applied, skipped, side } = outcome
    // What the step removed, or brought back, as seen from the side just written.
    const removed = applied.filter((c) => !(side === 'before' ? c.before : c.after)).map((c) => c.id)
    const back = applied.filter((c) => (side === 'before' ? c.before : c.after)).map((c) => c.id)
    markGone(removed)
    unmarkGone(back)
    const open = router.state.location.pathname.match(/^\/([ip])\/([^/]+)/)
    if (open && removed.includes(open[2]!)) {
      void navigate(open[1] === 'i' ? { to: '/', replace: true } : { to: '/notes', replace: true })
    }
    if (applied.length) {
      const what = applied.length === 1 ? nameOf(applied[0]!) : t('history.changes', { n: applied.length })
      toast(t(side === 'before' ? 'history.undone' : 'history.redone', { what }))
    }
    if (skipped.length) toast(t('history.skipped', { n: skipped.length }))
  }

  return {
    undo: async () => report(await actions.undo()),
    redo: async () => report(await actions.redo()),
    /** A toast's "Undo": exactly the step it reports, whatever happened since. */
    undoStep: async (id: number | undefined) => report(await actions.undoStep(id)),
  }
}

/** ← → in the top bar, and Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y outside text fields (those undo their own text). */
export function UndoRedoButtons() {
  const { t } = useI18n()
  const { actions } = useVault()
  useSyncExternalStore(actions.history.subscribe, actions.history.getVersion)
  const undo = useUndo()
  const ref = useRef(undo)
  ref.current = undo

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || !(isMac ? e.metaKey : e.ctrlKey) || e.altKey) return
      const key = e.key.toLowerCase()
      const redo = (key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey && !isMac)
      if (!redo && !(key === 'z' && !e.shiftKey)) return
      // A field, a page or a dialog being typed in keeps its own undo.
      if (isEditableTarget(e.target) || document.querySelector('[role="dialog"], [role="menu"]')) return
      e.preventDefault()
      void (redo ? ref.current.redo() : ref.current.undo())
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const mod = modKey === '⌘' ? '⌘' : 'Ctrl+'
  return (
    <div className="flex items-center">
      <IconButton
        label={t('history.undo')}
        shortcut={`${mod}Z`}
        disabled={!actions.history.canUndo()}
        onClick={() => void undo.undo()}
        data-undo
      >
        <Undo2 />
      </IconButton>
      <IconButton
        label={t('history.redo')}
        shortcut={`${mod}${isMac ? '⇧Z' : 'Y'}`}
        disabled={!actions.history.canRedo()}
        onClick={() => void undo.redo()}
        data-redo
      >
        <Redo2 />
      </IconButton>
    </div>
  )
}
