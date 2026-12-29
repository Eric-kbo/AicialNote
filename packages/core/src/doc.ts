import { z } from 'zod'

/**
 * Rich text, stored as a ProseMirror / Tiptap JSON document: the body of a page and the notes of a card. Kept loose
 * on purpose: unknown node types survive a round trip.
 */
export const docSchema = z.looseObject({
  type: z.literal('doc'),
  content: z.array(z.looseObject({ type: z.string() })).optional(),
})
export type NoteDoc = z.infer<typeof docSchema>

export function emptyDoc(): NoteDoc {
  return { type: 'doc', content: [{ type: 'paragraph' }] }
}

/** Nothing but empty paragraphs. A rule, a table or a list counts as content even without text. */
export function isEmptyDoc(doc: NoteDoc | undefined): boolean {
  return (doc?.content ?? []).every(
    (n) => n.type === 'paragraph' && !((n as PMNode).content ?? []).some((c) => c.type !== 'text' || c.text?.trim()),
  )
}

interface PMNode {
  type: string
  text?: string
  attrs?: Record<string, unknown>
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>
  content?: PMNode[]
}

// --- plain text → document ----------------------------------------------------

const LINK = /https?:\/\/[^\s<>"'，。；、）)]+/g

/** One line as text nodes, its links clickable. */
function inline(line: string): PMNode[] {
  const out: PMNode[] = []
  let at = 0
  for (const m of line.matchAll(LINK)) {
    if (m.index > at) out.push({ type: 'text', text: line.slice(at, m.index) })
    out.push({ type: 'text', text: m[0], marks: [{ type: 'link', attrs: { href: m[0] } }] })
    at = m.index + m[0].length
  }
  if (at < line.length) out.push({ type: 'text', text: line.slice(at) })
  return out
}

/** Plain text (what paste couldn't place) as a document: a paragraph per line, links clickable. */
export function textToDoc(text: string): NoteDoc {
  const lines = text.replace(/\r\n?/g, '\n').trim().split('\n')
  return {
    type: 'doc',
    content: lines.map((l) => (l.trim() ? { type: 'paragraph', content: inline(l.trimEnd()) } : { type: 'paragraph' })),
  }
}

// --- document → text -------------------------------------------------------------

const BLOCKS = new Set([
  'paragraph',
  'heading',
  'blockquote',
  'codeBlock',
  'listItem',
  'taskItem',
  'tableRow',
  'horizontalRule',
])

/** Plain text of a document, one line per block. Used for search and previews. */
export function docToText(doc: NoteDoc | undefined): string {
  if (!doc) return ''
  const out: string[] = []
  let line = ''
  const flush = () => {
    if (line.trim()) out.push(line.trim())
    line = ''
  }
  const walk = (n: PMNode) => {
    if (n.type === 'text') line += n.text ?? ''
    else if (n.type === 'hardBreak') line += ' '
    else if (n.type === 'tableCell' || n.type === 'tableHeader') {
      for (const c of n.content ?? []) walk(c)
      line += '  '
      return
    }
    for (const c of n.content ?? []) walk(c)
    if (BLOCKS.has(n.type)) flush()
  }
  walk(doc as PMNode)
  flush()
  return out.join('\n')
}

function escapeMd(s: string) {
  return s.replace(/([\\`*_[\]#|<>])/g, '\\$1')
}

function inlineMd(nodes: PMNode[] | undefined): string {
  let out = ''
  for (const n of nodes ?? []) {
    if (n.type === 'hardBreak') {
      out += '  \n'
      continue
    }
    if (n.type !== 'text') {
      out += inlineMd(n.content)
      continue
    }
    const marks = new Set((n.marks ?? []).map((m) => m.type))
    if (marks.has('code')) {
      out += `\`${n.text ?? ''}\``
      continue
    }
    let t = escapeMd(n.text ?? '')
    if (marks.has('bold')) t = `**${t}**`
    if (marks.has('italic')) t = `*${t}*`
    if (marks.has('strike')) t = `~~${t}~~`
    if (marks.has('highlight')) t = `==${t}==`
    const link = n.marks?.find((m) => m.type === 'link')
    if (link && typeof link.attrs?.href === 'string') t = `[${t}](${link.attrs.href})`
    out += t
  }
  return out
}

function blockMd(n: PMNode, indent: string): string[] {
  const kids = n.content ?? []
  switch (n.type) {
    case 'paragraph':
      return [indent + inlineMd(kids)]
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(n.attrs?.level) || 1))
      return [`${indent}${'#'.repeat(level + 1)} ${inlineMd(kids)}`]
    }
    case 'blockquote':
      return kids.flatMap((c) => blockMd(c, indent)).map((l) => `> ${l}`)
    case 'codeBlock': {
      const lang = typeof n.attrs?.language === 'string' ? n.attrs.language : ''
      const text = kids.map((c) => c.text ?? '').join('')
      return [`${indent}\`\`\`${lang}`, ...text.split('\n').map((l) => indent + l), `${indent}\`\`\``]
    }
    case 'horizontalRule':
      return [`${indent}---`]
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return kids.flatMap((item, i) => {
        const marker =
          n.type === 'orderedList'
            ? `${i + 1}. `
            : n.type === 'taskList'
              ? `- [${item.attrs?.checked ? 'x' : ' '}] `
              : '- '
        const [first = '', ...rest] = (item.content ?? []).flatMap((c, j) =>
          blockMd(c, j === 0 ? '' : `${indent}${' '.repeat(marker.length)}`),
        )
        return [`${indent}${marker}${first.trimStart()}`, ...rest]
      })
    case 'table': {
      const rows = kids.map((row) =>
        (row.content ?? []).map((cell) =>
          (cell.content ?? [])
            .map((p) => inlineMd(p.content))
            .join(' ')
            .replace(/\|/g, '\\|'),
        ),
      )
      if (!rows.length) return []
      const width = Math.max(...rows.map((r) => r.length))
      const line = (r: string[]) => `${indent}| ${Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ')} |`
      return [line(rows[0]!), `${indent}|${' --- |'.repeat(width)}`, ...rows.slice(1).map(line)]
    }
    default:
      return kids.length ? kids.flatMap((c) => blockMd(c, indent)) : []
  }
}

/** Markdown rendering of a document. Headings start at `##` (the title is `#`). */
export function docToMarkdown(doc: NoteDoc | undefined): string {
  if (!doc) return ''
  const blocks = ((doc as PMNode).content ?? []).map((b) => blockMd(b, '').join('\n'))
  return blocks
    .filter((b, i) => b.trim() || (i > 0 && blocks[i - 1]?.trim()))
    .join('\n\n')
    .trim()
}
