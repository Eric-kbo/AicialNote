import { docToMarkdown, docToText } from '@aicialnote/core'
import { describe, expect, it } from 'vitest'
import { inline, markdownToDoc, type PMNode } from '../src/markdown'

const types = (nodes: PMNode[] | undefined) => (nodes ?? []).map((n) => n.type)

describe('markdownToDoc', () => {
  it('reads back what docToMarkdown writes', () => {
    const md = [
      '## 洛杉矶代理',
      '',
      '到期前 **3 天** 续费，见 [控制台](https://example.com/panel)。',
      '',
      '- 第一步',
      '  - 子步骤',
      '- 第二步',
      '',
      '1. one',
      '2. two',
      '',
      '- [x] 已付款',
      '- [ ] 待验证',
      '',
      '> 注意限速',
      '',
      '```sh',
      'curl -x socks5://1.2.3.4:1080 https://example.com',
      '```',
      '',
      '| IP | 端口 |',
      '| --- | --- |',
      '| 1.2.3.4 | 8080 |',
      '',
      '---',
    ].join('\n')
    expect(docToMarkdown(markdownToDoc(md))).toBe(md)
  })

  it('builds the node types the editor knows', () => {
    const doc = markdownToDoc('# Title\n\n### Sub\n\n- a\n- [ ] b\n\n| h |\n| --- |\n| c |') as { content: PMNode[] }
    expect(types(doc.content)).toEqual(['heading', 'heading', 'bulletList', 'taskList', 'table'])
    // "#" is the page title in the readable copy, so "##" is the first heading level inside a page.
    expect(doc.content.slice(0, 2).map((n) => n.attrs?.level)).toEqual([1, 2])
    const table = doc.content[4]!
    expect(types(table.content?.[0]?.content)).toEqual(['tableHeader'])
    expect(types(table.content?.[1]?.content)).toEqual(['tableCell'])
  })

  it('keeps the lines of a paragraph apart', () => {
    const doc = markdownToDoc('user: alice\npass: s3cret')
    expect(docToText(doc)).toBe('user: alice pass: s3cret')
    expect(types((doc as { content: PMNode[] }).content[0]!.content)).toEqual(['text', 'hardBreak', 'text'])
  })

  it('never loses characters of a value that only looks like Markdown', () => {
    const literal = (text: string) =>
      inline(text)
        .map((n) => n.text)
        .join('')
    for (const value of [
      'a*b*c',
      'my_user_name',
      'p__w__d',
      'x==y==z',
      'k~~l~~m',
      '2*3*4',
      'C:\\Users\\me',
      '<not a tag>',
    ]) {
      expect(literal(value)).toBe(value)
      expect(inline(value).every((n) => !n.marks)).toBe(true)
    }
  })

  it('keeps code spans verbatim, and makes links only for web and mail addresses', () => {
    expect(inline('密码 `Pa**ss_w0rd\\!` 勿外传')).toEqual([
      { type: 'text', text: '密码 ' },
      { type: 'text', text: 'Pa**ss_w0rd\\!', marks: [{ type: 'code' }] },
      { type: 'text', text: ' 勿外传' },
    ])
    expect(inline('[x](javascript:alert(1))').some((n) => n.marks)).toBe(false)
    expect(inline('[站点](https://a.example/)')[0]).toEqual({
      type: 'text',
      text: '站点',
      marks: [{ type: 'link', attrs: { href: 'https://a.example/' } }],
    })
  })

  it('returns an editable document for empty input', () => {
    expect(markdownToDoc('  \n')).toEqual({ type: 'doc', content: [{ type: 'paragraph' }] })
  })
})
