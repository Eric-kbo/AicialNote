import { emptyDoc, isEmptyDoc, type NoteDoc } from '@aicialnote/core'
import { type Editor, EditorContent, useEditor, useEditorState } from '@tiptap/react'
import { Bold, Highlighter, Italic, Strikethrough } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import { cn, isMac, modKey } from '../lib/utils'
import { CardNotesHeader } from './CardNotes'
import { BLOCKS } from './notes/blocks'
import { openLinkOnModClick, richTextExtensions } from './notes/extensions'
import { Divider, Tool } from './notes/tools'

const SAVE_DELAY = 800

/**
 * The rich text notes of a card (loaded on first use, like the page editor). Saves while typing, on blur and on
 * unmount; empty notes are saved as none, so the card shows no empty box.
 */
export default function CardNotesEditor(props: {
  doc: NoteDoc | undefined
  autoFocus?: boolean
  onSave: (doc: NoteDoc | undefined) => void
  /** Left without content: the notes area goes away. */
  onEmpty: () => void
}) {
  const { t } = useI18n()
  const [focused, setFocused] = useState(false)
  const pending = useRef<NoteDoc | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lastSaved = useRef(JSON.stringify(props.doc ?? null))
  const onSave = useRef(props.onSave)
  onSave.current = props.onSave

  const flush = () => {
    clearTimeout(timer.current)
    const doc = pending.current
    if (!doc) return
    pending.current = null
    const next = isEmptyDoc(doc) ? undefined : doc
    const text = JSON.stringify(next ?? null)
    if (text === lastSaved.current) return
    lastSaved.current = text
    onSave.current(next)
  }
  const flushRef = useRef(flush)
  flushRef.current = flush

  const editor = useEditor({
    extensions: richTextExtensions(t, t('card.notesPlaceholder')),
    content: props.doc ?? emptyDoc(),
    editorProps: {
      attributes: { class: 'note-content card-notes', 'data-card-notes-editor': '', spellcheck: 'false' },
      handleClick: (_view, _pos, event) => openLinkOnModClick(event),
      handleKeyDown: (_view, event) => {
        // Esc leaves the notes, like every other field.
        if (event.key !== 'Escape') return false
        ;(event.target as HTMLElement).blur()
        return true
      },
    },
    onUpdate: ({ editor }) => {
      pending.current = editor.getJSON() as NoteDoc
      clearTimeout(timer.current)
      timer.current = setTimeout(() => flushRef.current(), SAVE_DELAY)
    },
    onFocus: () => setFocused(true),
    onBlur: ({ editor }) => {
      setFocused(false)
      flushRef.current()
      if (isEmptyDoc(editor.getJSON() as NoteDoc)) props.onEmpty()
    },
  })

  useEffect(() => {
    if (!props.autoFocus || !editor) return
    editor.view.dom.focus()
    editor.commands.focus('end')
    // Only when the notes are first added.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor])

  // Save before the tab hides or the card goes away.
  useEffect(() => {
    const onHide = () => document.visibilityState === 'hidden' && flushRef.current()
    document.addEventListener('visibilitychange', onHide)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      flushRef.current()
    }
  }, [])

  // Notes pulled from another device. Local edits in flight win.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const incoming = JSON.stringify(props.doc ?? null)
    if (incoming === lastSaved.current || pending.current) return
    lastSaved.current = incoming
    editor.commands.setContent(props.doc ?? emptyDoc(), { emitUpdate: false })
  }, [editor, props.doc])

  return (
    <>
      <CardNotesHeader>{editor && <NotesToolbar editor={editor} visible={focused} />}</CardNotesHeader>
      <EditorContent editor={editor} />
    </>
  )
}

/** Marks and lists only: menus and pop-ups would take the focus out of a card. */
function NotesToolbar({ editor, visible }: { editor: Editor; visible: boolean }) {
  const { t } = useI18n()
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive('bold'),
      italic: e.isActive('italic'),
      strike: e.isActive('strike'),
      highlight: e.isActive('highlight'),
      block: BLOCKS.find((b) => b.isActive?.(e) && b.id !== 'paragraph')?.id,
    }),
  })
  const chain = () => editor.chain().focus()
  const mod = modKey === '⌘' ? '⌘' : 'Ctrl+'
  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      className={cn('-mr-1 flex items-center gap-0.5', !visible && 'invisible')}
      data-card-notes-toolbar
    >
      <Tool label={t('editor.bold')} shortcut={`${mod}B`} active={s.bold} onClick={() => chain().toggleBold().run()}>
        <Bold />
      </Tool>
      <Tool
        label={t('editor.italic')}
        shortcut={`${mod}I`}
        active={s.italic}
        onClick={() => chain().toggleItalic().run()}
      >
        <Italic />
      </Tool>
      <Tool
        label={t('editor.strike')}
        shortcut={`${mod}${isMac ? '⇧S' : 'Shift+S'}`}
        active={s.strike}
        onClick={() => chain().toggleStrike().run()}
      >
        <Strikethrough />
      </Tool>
      <Tool label={t('editor.highlight')} active={s.highlight} onClick={() => chain().toggleHighlight().run()}>
        <Highlighter />
      </Tool>
      <Divider />
      {BLOCKS.filter((b) => ['bullet', 'ordered', 'task'].includes(b.id)).map((b) => (
        <Tool key={b.id} label={t(b.label)} active={s.block === b.id} onClick={() => b.run(editor)}>
          {b.icon}
        </Tool>
      ))}
    </div>
  )
}
