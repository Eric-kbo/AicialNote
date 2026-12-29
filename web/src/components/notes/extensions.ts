import Highlight from '@tiptap/extension-highlight'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { TableKit } from '@tiptap/extension-table'
import { Placeholder } from '@tiptap/extensions'
import StarterKit from '@tiptap/starter-kit'
import type { useI18n } from '../../i18n'
import { isMac } from '../../lib/utils'

/**
 * What rich text can hold, for page bodies and card notes alike, so both write the same document shape
 * (docs/data-format.md lists it).
 */
export function richTextExtensions(t: ReturnType<typeof useI18n>['t'], placeholder: string) {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      link: { openOnClick: false, autolink: true, defaultProtocol: 'https' },
    }),
    TaskList,
    TaskItem.configure({
      nested: true,
      a11y: { checkboxLabel: (node) => t('editor.taskCheckbox', { text: node.textContent || t('editor.task') }) },
    }),
    TableKit.configure({ table: { resizable: false } }),
    Highlight,
    Placeholder.configure({ placeholder }),
  ]
}

/** Ctrl+click (⌘ on a Mac) opens a link; a plain click places the cursor for editing. */
export function openLinkOnModClick(event: MouseEvent): boolean {
  const a = (event.target as HTMLElement).closest('a')
  if (a && (isMac ? event.metaKey : event.ctrlKey)) {
    window.open(a.href, '_blank', 'noopener,noreferrer')
    return true
  }
  return false
}
