import { docToText, type NoteDoc } from '@aicialnote/core'
import { lazy, type ReactNode, Suspense } from 'react'
import { useI18n } from '../i18n'

// Tiptap is heavy; it loads the first time a card with notes shows. Until then the notes show as plain text.
const CardNotesEditor = lazy(() => import('./CardNotesEditor'))

/** The notes area under a card's fields. Only rendered when the card has notes, or while they are being added. */
export function CardNotes(props: {
  doc: NoteDoc | undefined
  autoFocus?: boolean
  onSave: (doc: NoteDoc | undefined) => void
  onEmpty: () => void
}) {
  return (
    <div data-card-notes className="border-t border-line px-3 pb-3">
      <Suspense
        fallback={
          <>
            <CardNotesHeader />
            <p className="note-content card-notes whitespace-pre-wrap">{docToText(props.doc)}</p>
          </>
        }
      >
        <CardNotesEditor {...props} />
      </Suspense>
    </div>
  )
}

/** "备注" and, while editing, the toolbar. Its height never changes, so the text doesn't jump on focus. */
export function CardNotesHeader({ children }: { children?: ReactNode }) {
  const { t } = useI18n()
  return (
    <div className="flex h-8 items-center justify-between gap-2">
      <span className="text-xs text-fg-3">{t('detail.notes')}</span>
      {children}
    </div>
  )
}
