import {
  type DropPosition,
  flattenPages,
  isWithin,
  type Note,
  type NoteColor,
  orderAfter,
  orderAtEnd,
  planIndent,
  planMove,
  planOutdent,
  sectionOf,
  subtree,
} from '@aicialnote/core'
import { useNavigate, useRouter } from '@tanstack/react-router'
import { useSyncExternalStore } from 'react'
import { useNoteTree, useVault } from '../../data/vault'
import { useI18n } from '../../i18n'
import { getPrefs, setPrefs, toggleIn } from '../../lib/prefs'
import { useUndo } from '../UndoRedo'
import { toast } from '../ui/toast'
import { requestNameFocus } from '../ui-state'
import { isGone, markGone } from './gone'

// --- which row is being renamed (one at a time, app-wide) ---------------------

let renaming: string | null = null
const listeners = new Set<() => void>()
export function startRename(id: string | null) {
  renaming = id
  for (const l of listeners) l()
}
export function useRenaming(): string | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => renaming,
  )
}

/** One-shot: focus the title of this page when its editor mounts. */
let focusTitleFor: string | null = null
export function requestTitleFocus(id: string) {
  focusTitleFor = id
}
export function consumeTitleFocus(id: string) {
  if (focusTitleFor !== id) return false
  focusTitleFor = null
  return true
}

/** Where the app goes when the open page, or a node above it, is deleted. */
export type Landing = { to: 'page' | 'section'; id: string } | { to: 'notes' }

export function noteTitle(note: Note, t: ReturnType<typeof useI18n>['t']): string {
  if (note.title.trim()) return note.title
  const untitled = {
    notebook: 'nb.untitledNotebook',
    section: 'nb.untitledSection',
    page: 'nb.untitledPage',
    accountList: 'nb.untitledList',
    account: 'list.untitled',
  } as const
  return t(untitled[note.kind])
}

export function useNoteCommands() {
  const { actions } = useVault()
  const tree = useNoteTree()
  const navigate = useNavigate()
  const router = useRouter()
  const { t } = useI18n()
  const undo = useUndo()

  const openPage = (id: string) => void navigate({ to: '/p/$pageId', params: { pageId: id } })
  const openSection = (id: string) => void navigate({ to: '/s/$sectionId', params: { sectionId: id } })

  /**
   * Where to go when `note` is deleted while it, or a page below it, is open: the next row of the section, else the
   * row before, else the empty section. A deleted section or notebook goes back to the notebooks. Null when the
   * open page stays.
   */
  const landingFor = (note: Note): Landing | null => {
    const open = router.state.location.pathname.match(/^\/[ps]\/([^/]+)/)?.[1]
    if (!tree || !open || !isWithin(tree, open, note.id)) return null
    const section = sectionOf(tree, note.id)
    if (note.kind === 'notebook' || note.kind === 'section' || !section) return { to: 'notes' }
    const doomed = new Set(subtree(tree, note.id).map((n) => n.id))
    const rows = flattenPages(tree, section.id, new Set(getPrefs().collapsedPages)).filter((r) => !isGone(r.page.id))
    const i = rows.findIndex((r) => r.page.id === note.id)
    const next = [...rows.slice(i + 1), ...rows.slice(0, Math.max(0, i)).reverse()].find((r) => !doomed.has(r.page.id))
    return next ? { to: 'page', id: next.page.id } : { to: 'section', id: section.id }
  }

  const land = (landing: Landing) => {
    if (landing.to === 'page') void navigate({ to: '/p/$pageId', params: { pageId: landing.id }, replace: true })
    else if (landing.to === 'section')
      void navigate({ to: '/s/$sectionId', params: { sectionId: landing.id }, replace: true })
    else void navigate({ to: '/notes', replace: true })
  }

  /** Writes a planned move: accounts move by their item's location, everything else by its note file. */
  const apply = async (id: string, plan: { parentId: string | null; order: string }) => {
    if (tree?.byId.get(id)?.kind === 'account') {
      if (plan.parentId) await actions.placeItem(id, { parentId: plan.parentId, order: plan.order })
      return
    }
    await actions.updateNote(id, (d) => {
      d.parentId = plan.parentId
      d.order = plan.order
    })
  }

  return {
    tree,
    openPage,
    openSection,

    /** Notebook + first section + first page, then rename the notebook. */
    async createNotebook() {
      if (!tree) return
      const nb = await actions.createNote({
        kind: 'notebook',
        parentId: null,
        order: orderAtEnd(tree, null),
        title: t('nb.defaultNotebook'),
        color: 'blue',
      })
      const section = await actions.createNote({
        kind: 'section',
        parentId: nb.id,
        order: 'a0',
        title: t('nb.defaultSection'),
        color: 'blue',
      })
      const page = await actions.createNote({ kind: 'page', parentId: section.id, order: 'a0' })
      setPrefs((p) => ({ ...p, closedNotebooks: toggleIn(p.closedNotebooks, nb.id, false) }))
      openPage(page.id)
      startRename(nb.id)
    },

    async createSection(notebookId: string) {
      if (!tree) return
      const colors: NoteColor[] = ['blue', 'green', 'yellow', 'purple', 'red', 'gray']
      const count = tree.children.get(notebookId)?.length ?? 0
      const section = await actions.createNote({
        kind: 'section',
        parentId: notebookId,
        order: orderAtEnd(tree, notebookId),
        title: t('nb.untitledSection'),
        color: colors[count % colors.length],
      })
      setPrefs((p) => ({ ...p, closedNotebooks: toggleIn(p.closedNotebooks, notebookId, false) }))
      openSection(section.id)
      startRename(section.id)
    },

    /** New page at the end of a section, or right after `afterId`, or as a subpage of `parentPageId`. */
    async createPage(opts: { sectionId: string; afterId?: string; parentPageId?: string }) {
      if (!tree) return
      const parentId = opts.parentPageId ?? opts.sectionId
      const order = opts.afterId ? orderAfter(tree, opts.afterId) : orderAtEnd(tree, parentId)
      const page = await actions.createNote({ kind: 'page', parentId, order })
      if (opts.parentPageId) setPrefs((p) => ({ ...p, collapsedPages: toggleIn(p.collapsedPages, parentId, false) }))
      requestTitleFocus(page.id)
      openPage(page.id)
      return page
    },

    /** New account at the end of a section or an account list; opens it with the name focused. */
    async createAccount(parentId: string) {
      if (!tree) return
      const [item] = await actions.createItems([
        (d) => {
          d.location = { parentId, order: orderAtEnd(tree, parentId) }
        },
      ])
      if (tree.byId.get(parentId)?.kind === 'accountList')
        setPrefs((p) => ({ ...p, collapsedPages: toggleIn(p.collapsedPages, parentId, false) }))
      requestNameFocus(item!.id)
      openPage(item!.id)
    },

    async createAccountList(sectionId: string) {
      if (!tree) return
      const list = await actions.createNote({
        kind: 'accountList',
        parentId: sectionId,
        order: orderAtEnd(tree, sectionId),
        title: t('nb.defaultList'),
      })
      requestTitleFocus(list.id)
      openPage(list.id)
    },

    /** Deletes a node (and what is below it); when it was open, opens the row next to it. Returns where it went. */
    async remove(note: Note): Promise<Landing | null> {
      const name = noteTitle(note, t)
      const landing = landingFor(note)
      markGone(tree ? subtree(tree, note.id).map((n) => n.id) : [note.id])
      if (landing) land(landing)
      // "Undo" in the toast undoes this very step (it brings the ids back from `gone` too).
      if (note.kind === 'account') {
        const deleted = await actions.deleteItem(note.id)
        const stepId = actions.history.lastId()
        if (deleted)
          toast(t('detail.deleted', { id: deleted.displayId }), {
            action: { label: t('common.undo'), onClick: () => void undo.undoStep(stepId) },
          })
        return landing
      }
      const removed = await actions.deleteNote(note.id)
      const stepId = actions.history.lastId()
      if (!removed.notes.length) return landing
      const n = removed.notes.length - 1
      const message = removed.unfiled.length
        ? t('nb.deletedUnfiled', { name, n: removed.unfiled.length })
        : n > 0
          ? t('nb.deletedN', { name, n })
          : t('nb.deleted', { name })
      toast(message, {
        action: { label: t('common.undo'), onClick: () => void undo.undoStep(stepId) },
        duration: removed.unfiled.length ? 9000 : undefined,
      })
      return landing
    },

    /** Takes an account out of the notebooks; it stays in the account list as "unfiled". */
    async unfile(note: Note) {
      const item = tree?.items.get(note.id)
      if (!item?.location) return
      await actions.placeItem(note.id, null)
      const stepId = actions.history.lastId()
      toast(t('nb.unfiled', { name: noteTitle(note, t) }), {
        action: { label: t('common.undo'), onClick: () => void undo.undoStep(stepId) },
      })
    },

    async move(id: string, targetId: string, position: DropPosition) {
      if (!tree) return
      const plan = planMove(tree, id, targetId, position)
      if (!plan) return
      await apply(id, plan)
      if (position === 'inside') {
        const target = tree.byId.get(targetId)
        if (target?.kind === 'notebook')
          setPrefs((p) => ({ ...p, closedNotebooks: toggleIn(p.closedNotebooks, targetId, false) }))
        if (target?.kind === 'page' || target?.kind === 'accountList')
          setPrefs((p) => ({ ...p, collapsedPages: toggleIn(p.collapsedPages, targetId, false) }))
      }
    },

    async indent(id: string) {
      if (!tree) return
      const plan = planIndent(tree, id)
      if (!plan) return
      if (plan.parentId) setPrefs((p) => ({ ...p, collapsedPages: toggleIn(p.collapsedPages, plan.parentId!, false) }))
      await apply(id, plan)
    },

    async outdent(id: string) {
      if (!tree) return
      const plan = planOutdent(tree, id)
      if (!plan) return
      await apply(id, plan)
    },

    rename(id: string, title: string) {
      void actions.updateNote(id, (d) => {
        d.title = title
      })
    },

    setColor(id: string, color: NoteColor) {
      void actions.updateNote(id, (d) => {
        d.color = color
      })
    },
  }
}

export function rememberPage(sectionId: string, pageId: string) {
  const p = getPrefs()
  if (p.lastPage[sectionId] === pageId && p.lastSection === sectionId) return
  setPrefs((prev) => ({ ...prev, lastSection: sectionId, lastPage: { ...prev.lastPage, [sectionId]: pageId } }))
}
