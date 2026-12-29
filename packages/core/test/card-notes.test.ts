import { describe, expect, it } from 'vitest'
import { cardToText, createItem, itemToLine, searchText } from '../src/item'
import { docToText, emptyDoc, isEmptyDoc, textToDoc } from '../src/notes'
import { entryToCard, parsePaste } from '../src/paste'
import { itemsToCsv, itemToMarkdown } from '../src/readable'
import { itemSchema, parseWith, serialize } from '../src/schema'
import { createCard, createVaultMeta } from '../src/templates'

describe('one line per ID (bulk copy)', () => {
  it('joins the values of every card with ----, so smart paste reads it back', () => {
    const item = createItem({ seq: 1, name: 'x' })
    const g = createCard('google', 'zh')
    g.fields[0]!.value = 'a1@gmail.com'
    g.fields[1]!.value = 'Pw1'
    g.fields[2]!.value = 'JBSWY3DPEHPK3PXP'
    const addr = createCard('address', 'zh')
    addr.fields.find((f) => f.type === 'multiline')!.value = '第一行\n第二行'
    item.cards.push(g, addr)
    expect(itemToLine(item)).toBe('a1@gmail.com----Pw1----JBSWY3DPEHPK3PXP----第一行 第二行')
    expect(
      parsePaste(itemToLine(item))
        .entries[0]!.values.slice(0, 3)
        .map((v) => v.role),
    ).toEqual(['account', 'password', 'totp'])
    expect(itemToLine(createItem({ seq: 2, name: 'Only a name' }))).toBe('Only a name')
  })
})

describe('card notes', () => {
  it('turns pasted text into a document: a paragraph per line, links clickable', () => {
    expect(textToDoc('温馨提示：首次登录\n\n教程 https://docs.example.com/a 看这里')).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '温馨提示：首次登录' }] },
        { type: 'paragraph' },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '教程 ' },
            {
              type: 'text',
              text: 'https://docs.example.com/a',
              marks: [{ type: 'link', attrs: { href: 'https://docs.example.com/a' } }],
            },
            { type: 'text', text: ' 看这里' },
          ],
        },
      ],
    })
  })

  it('tells notes with content from empty ones', () => {
    expect(isEmptyDoc(undefined)).toBe(true)
    expect(isEmptyDoc(emptyDoc())).toBe(true)
    expect(isEmptyDoc({ type: 'doc', content: [{ type: 'paragraph' }, { type: 'paragraph' }] })).toBe(true)
    expect(isEmptyDoc(textToDoc('x'))).toBe(false)
    // structure without text still counts
    expect(isEmptyDoc({ type: 'doc', content: [{ type: 'horizontalRule' }] })).toBe(false)
  })

  it('puts what paste did not recognise into the card it came with', () => {
    const e = parsePaste('账号 a1@gmail.com 密码 Pw1 温馨提示 首次登录后请修改密码').entries[0]!
    const card = entryToCard(e, 'google', 'zh')
    expect(docToText(card.notes)).toBe('温馨提示 首次登录后请修改密码')
    // nothing left over: no notes key at all
    expect(entryToCard(parsePaste('a1@gmail.com----pw1').entries[0]!, 'google', 'zh')).not.toHaveProperty('notes')
    // nothing recognised: the text still has a home
    const custom = entryToCard(parsePaste('随便一段话').entries[0]!, 'custom', 'zh')
    expect(docToText(custom.notes)).toBe('随便一段话')
  })

  it('copies, searches and mirrors the notes of a card', () => {
    const card = createCard('google', 'zh')
    card.fields[0]!.value = 'a1@gmail.com'
    card.notes = textToDoc('首次登录后请修改密码')
    expect(cardToText(card)).toBe('邮箱: a1@gmail.com\n\n首次登录后请修改密码')
    // a copied card reads back with its notes
    expect(docToText(entryToCard(parsePaste(cardToText(card)).entries[0]!, 'google', 'zh').notes)).toBe(
      '首次登录后请修改密码',
    )

    const item = createItem({ seq: 1, name: 'x' })
    item.cards.push(card)
    expect(searchText(item)).toContain('首次登录后请修改密码')
    const meta = createVaultMeta('zh')
    expect(itemToMarkdown(item, meta)).toContain('首次登录后请修改密码')
    expect(itemsToCsv([item], meta)).toContain('Google · 备注')
    expect(itemsToCsv([item], meta)).toContain('首次登录后请修改密码')
  })

  it('reads the notes of every template back from "copy card", after a multi-line field too', () => {
    for (const id of ['google', 'website', 'proxy', 'address', 'profile']) {
      const card = createCard(id, 'zh')
      for (const f of card.fields)
        f.value = f.type === 'multiline' ? '第一行\n第二行' : f.type === 'email' ? 'a@b.com' : 'v1'
      card.notes = textToDoc('备注一行')
      const back = entryToCard(parsePaste(cardToText(card)).entries[0]!, id, 'zh')
      expect(docToText(back.notes), id).toBe('备注一行')
      const multi = card.fields.find((f) => f.type === 'multiline')
      if (multi) expect(back.fields.find((f) => f.label === multi.label)?.value, id).toBe('第一行\n第二行')
    }
  })

  it('keeps the notes of a card through the on-drive format', () => {
    const item = createItem({ seq: 1 })
    const card = createCard('google', 'zh')
    card.notes = textToDoc('line one')
    item.cards.push(card)
    const back = parseWith(itemSchema, serialize(item), 'item')
    expect(back.cards[0]!.notes).toEqual(card.notes)
    // a card without notes has no key
    expect(JSON.parse(serialize({ ...item, cards: [createCard('google', 'zh')] })).cards[0]).not.toHaveProperty('notes')
  })
})
