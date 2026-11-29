import type { NoteDoc } from '@aicialnote/core'

/**
 * Markdown → the page body format (a Tiptap document). The inverse of `docToMarkdown` in core, limited to what the
 * editor has nodes for: headings, paragraphs, bullet / numbered / task lists, quotes, code blocks, tables, rules,
 * and bold, italic, strike, highlight, code and links inline.
 *
 * `docToMarkdown` writes a level-1 heading as `##` because `#` is the page title, so `##` reads back as level 1.
 */

interface PMMark {
  type: string
  attrs?: Record<string, unknown>
}

/** Carries an index signature because stored documents are loose: unknown keys survive a round trip. */
export type PMNode = {
  type: string
  text?: string
  attrs?: Record<string, unknown>
  marks?: PMMark[]
  content?: PMNode[]
  [key: string]: unknown
}

const MAX_HEADING = 3

export function markdownToDoc(markdown: string): NoteDoc {
  const content = markdownToBlocks(markdown)
  return { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] }
}

export function markdownToBlocks(markdown: string): PMNode[] {
  return blocks(markdown.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'))
}

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*$/
const RULE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/
const QUOTE = /^\s{0,3}>\s?(.*)$/
const LIST = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/
const TASK = /^\[([ xX])\]\s+(.*)$/
const TABLE_ROW = /^\s*\|.*\|\s*$/
const TABLE_RULE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/

function blocks(lines: string[]): PMNode[] {
  const out: PMNode[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) {
      i++
      continue
    }

    const fence = line.match(FENCE)
    if (fence) {
      const body: string[] = []
      i++
      while (i < lines.length && !new RegExp(`^\\s*${fence[1]![0]}{${fence[1]!.length},}\\s*$`).test(lines[i]!)) {
        body.push(lines[i++]!)
      }
      i++ // the closing fence, or the end of the text
      const text = body.join('\n')
      out.push({
        type: 'codeBlock',
        attrs: { language: fence[2] || null },
        ...(text ? { content: [{ type: 'text', text }] } : {}),
      })
      continue
    }

    const heading = line.match(HEADING)
    if (heading) {
      const level = Math.min(MAX_HEADING, Math.max(1, heading[1]!.length - 1))
      out.push(withInline({ type: 'heading', attrs: { level } }, heading[2]!))
      i++
      continue
    }

    if (RULE.test(line)) {
      out.push({ type: 'horizontalRule' })
      i++
      continue
    }

    if (QUOTE.test(line)) {
      const body: string[] = []
      while (i < lines.length && QUOTE.test(lines[i]!)) body.push(lines[i++]!.match(QUOTE)![1]!)
      const inner = blocks(body)
      out.push({ type: 'blockquote', content: inner.length ? inner : [{ type: 'paragraph' }] })
      continue
    }

    if (TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]!)) {
      const rows = [cells(line)]
      i += 2
      while (i < lines.length && TABLE_ROW.test(lines[i]!)) rows.push(cells(lines[i++]!))
      out.push(table(rows))
      continue
    }

    if (LIST.test(line)) {
      const start = i
      while (i < lines.length && (LIST.test(lines[i]!) || (lines[i]!.trim() && /^\s+/.test(lines[i]!)))) i++
      out.push(...lists(lines.slice(start, i)))
      continue
    }

    // A paragraph runs until a blank line or the start of another kind of block.
    const body: string[] = []
    while (i < lines.length && lines[i]!.trim() && !(body.length && startsBlock(lines, i)))
      body.push(lines[i++]!.trim())
    out.push(paragraph(body))
  }
  return out
}

function startsBlock(lines: string[], i: number) {
  const line = lines[i]!
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    LIST.test(line) ||
    (TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]!))
  )
}

/** Lines of one paragraph keep their line breaks: pasted details ("user: a", "pass: b") must not run together. */
function paragraph(lines: string[]): PMNode {
  const content: PMNode[] = []
  for (const [i, line] of lines.entries()) {
    if (i > 0) content.push({ type: 'hardBreak' })
    content.push(...inline(line))
  }
  return content.length ? { type: 'paragraph', content } : { type: 'paragraph' }
}

function withInline(node: PMNode, text: string): PMNode {
  const content = inline(text)
  return content.length ? { ...node, content } : node
}

// --- lists -------------------------------------------------------------------

type ListType = 'bulletList' | 'orderedList' | 'taskList'

interface ListLine {
  indent: number
  type: ListType
  checked: boolean
  text: string
  /** Lines indented under the item that are not list items themselves. */
  more: string[]
}

function lists(lines: string[]): PMNode[] {
  const items: ListLine[] = []
  for (const line of lines) {
    const m = line.match(LIST)
    if (!m) {
      items.at(-1)?.more.push(line.trim())
      continue
    }
    const task = m[2] ? m[4]!.match(TASK) : null
    items.push({
      indent: m[1]!.length,
      type: task ? 'taskList' : m[3] ? 'orderedList' : 'bulletList',
      checked: task ? task[1] !== ' ' : false,
      text: task ? task[2]! : m[4]!,
      more: [],
    })
  }
  return nest(items)
}

/** Turns a flat run of list lines into lists; an item indented further than the one above it becomes its child. */
function nest(items: ListLine[]): PMNode[] {
  const out: PMNode[] = []
  let i = 0
  while (i < items.length) {
    const head = items[i]!
    const list: PMNode = { type: head.type, content: [] }
    while (i < items.length && items[i]!.indent <= head.indent && items[i]!.type === head.type) {
      const item = items[i++]!
      const children: ListLine[] = []
      while (i < items.length && items[i]!.indent > item.indent) children.push(items[i++]!)
      const content = [paragraph([item.text, ...item.more]), ...nest(children)]
      list.content!.push(
        item.type === 'taskList'
          ? { type: 'taskItem', attrs: { checked: item.checked }, content }
          : { type: 'listItem', content },
      )
    }
    out.push(list)
  }
  return out
}

// --- tables ------------------------------------------------------------------

function cells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return inner.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'))
}

function table(rows: string[][]): PMNode {
  const width = Math.max(...rows.map((r) => r.length))
  return {
    type: 'table',
    content: rows.map((row, r) => ({
      type: 'tableRow',
      content: Array.from({ length: width }, (_, c) => ({
        type: r === 0 ? 'tableHeader' : 'tableCell',
        content: [paragraph(row[c] ? [row[c] as string] : [])],
      })),
    })),
  }
}

// --- inline ------------------------------------------------------------------

const INLINE: Array<{ re: RegExp; mark: string }> = [
  { re: /^\*\*([^\s*](?:.*?[^\s])?)\*\*/, mark: 'bold' },
  { re: /^__([^\s_](?:.*?[^\s])?)__(?![A-Za-z0-9])/, mark: 'bold' },
  { re: /^~~([^\s~](?:.*?[^\s])?)~~/, mark: 'strike' },
  { re: /^==([^\s=](?:.*?[^\s])?)==/, mark: 'highlight' },
  { re: /^\*([^\s*](?:[^*]*?[^\s*])?)\*(?!\*)/, mark: 'italic' },
]
const CODE = /^(`+)([^`]|[^`].*?[^`])\1(?!`)/
const LINK = /^\[([^\]]*)\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/
const AUTOLINK = /^<(https?:\/\/[^\s>]+)>/
const SPECIAL = /[\\`*_~=[<]/
const WORD = /^[A-Za-z0-9]$/

/**
 * Inline Markdown → text nodes with marks. Underscore italics are left out on purpose: account names and
 * passwords are full of underscores, and `my_user_name` must stay exactly that.
 */
export function inline(text: string, marks: PMMark[] = []): PMNode[] {
  const out: PMNode[] = []
  let plain = ''
  const flush = () => {
    if (plain) out.push(textNode(plain, marks))
    plain = ''
  }
  let rest = text
  while (rest) {
    const next = rest.search(SPECIAL)
    if (next === -1) {
      plain += rest
      break
    }
    plain += rest.slice(0, next)
    rest = rest.slice(next)

    if (rest[0] === '\\' && rest.length > 1 && /[\\`*_[\]#|<>~=()!-]/.test(rest[1]!)) {
      plain += rest[1]
      rest = rest.slice(2)
      continue
    }
    const code = rest.match(CODE)
    if (code) {
      flush()
      out.push(textNode(code[2]!, [...marks, { type: 'code' }]))
      rest = rest.slice(code[0].length)
      continue
    }
    const link = rest.match(LINK) ?? rest.match(AUTOLINK)
    if (link && isSafeHref(link[2] ?? link[1]!)) {
      flush()
      const href = link[2] ?? link[1]!
      out.push(...inline(link[2] ? link[1] || href : href, [...marks, { type: 'link', attrs: { href } }]))
      rest = rest.slice(link[0].length)
      continue
    }
    const styled = INLINE.map((rule) => ({ rule, m: rest.match(rule.re) })).find((x) => x.m)
    // Markers inside a word are literal. "a*b*c" is far more likely a password than an italic "b".
    const inWord = WORD.test(plain.at(-1) ?? '') || WORD.test(rest[styled?.m?.[0].length ?? 0] ?? '')
    if (styled?.m && !inWord && !marks.some((m) => m.type === styled.rule.mark)) {
      flush()
      out.push(...inline(styled.m[1]!, [...marks, { type: styled.rule.mark }]))
      rest = rest.slice(styled.m[0].length)
      continue
    }
    plain += rest[0]
    rest = rest.slice(1)
  }
  flush()
  return out
}

function textNode(text: string, marks: PMMark[]): PMNode {
  return marks.length ? { type: 'text', text, marks } : { type: 'text', text }
}

/** Links are opened by a click in the app, so only ordinary web and mail links are kept as links. */
function isSafeHref(href: string) {
  return /^(https?:\/\/|mailto:)/i.test(href)
}
