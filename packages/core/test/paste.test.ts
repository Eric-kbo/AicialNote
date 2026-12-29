import { describe, expect, it } from 'vitest'
import { cardToText } from '../src/item'
import { entryToCard, guessName, guessTemplate, parsePaste } from '../src/paste'
import { createCard } from '../src/templates'

const roles = (text: string) => Object.fromEntries(parsePaste(text).entries[0]!.values.map((v) => [v.role, v.value]))

describe('parsePaste', () => {
  it('parses labelled text from a message and keeps the rest as notes', () => {
    const text =
      '账号 linda.russo.demo@gmail.com 密码 Kx92!mq 辅助邮箱 lr.backup.demo@outlook.com 温馨提示 首次登录后请注意，' +
      '修改密码、绑定辅助邮箱、添加验证手机。谷歌2fa身份验证器教程 https://docs.qq.com/doc/abc'
    const r = parsePaste(text)
    expect(r.mode).toBe('single')
    const e = r.entries[0]!
    expect(Object.fromEntries(e.values.map((v) => [v.role, v.value]))).toEqual({
      account: 'linda.russo.demo@gmail.com',
      password: 'Kx92!mq',
      recovery: 'lr.backup.demo@outlook.com',
    })
    expect(e.rest).toContain('温馨提示 首次登录后请注意')
    expect(e.rest).toContain('https://docs.qq.com/doc/abc')
    expect(guessTemplate(e)).toBe('google')
    // the whole address: it is what the owner looks for
    expect(guessName(e)).toBe('linda.russo.demo@gmail.com')
  })

  it('does not take the colon of a link for a label', () => {
    const e = parsePaste('账号 a1@gmail.com 密码 Pw1 温馨提示 首次登录\n教程 https://docs.example.com/guide')
      .entries[0]!
    expect(Object.fromEntries(e.values.map((v) => [v.role, v.value]))).toEqual({
      account: 'a1@gmail.com',
      password: 'Pw1',
    })
    expect(e.rest).toContain('教程 https://docs.example.com/guide')
  })

  it('parses labels with colons', () => {
    expect(roles('Email: a@b.com\nPassword: p@ss w\n2FA: JBSWY3DPEHPK3PXP')).toMatchObject({
      account: 'a@b.com',
      // One field per line: the whole rest of the line is the value.
      password: 'p@ss w',
      totp: 'JBSWY3DPEHPK3PXP',
    })
  })

  it('parses a ---- delimited line by value shape', () => {
    expect(roles('abc@gmail.com----Pass123----rec@outlook.com----JBSWY3DPEHPK3PXPJBSWY3DP')).toEqual({
      account: 'abc@gmail.com',
      password: 'Pass123',
      recovery: 'rec@outlook.com',
      totp: 'JBSWY3DPEHPK3PXPJBSWY3DP',
    })
  })

  it('treats a numeric password after the account as password, not phone', () => {
    expect(roles('abc@gmail.com----12345678')).toEqual({ account: 'abc@gmail.com', password: '12345678' })
  })

  it('parses bulk lines', () => {
    const r = parsePaste('a@gmail.com|p1\nb@gmail.com|p2\nc@gmail.com|p3')
    expect(r.mode).toBe('bulk')
    expect(r.entries).toHaveLength(3)
    expect(r.entries[2]!.values).toEqual([
      { role: 'account', value: 'c@gmail.com' },
      { role: 'password', value: 'p3' },
    ])
  })

  it('parses proxy formats', () => {
    expect(roles('1.2.3.4:8080:user1:secret')).toEqual({ host: '1.2.3.4:8080', username: 'user1', password: 'secret' })
    expect(roles('user1:secret@1.2.3.4:8080')).toEqual({ host: '1.2.3.4:8080', username: 'user1', password: 'secret' })
    expect(roles('1.2.3.4:8080 user1 secret 2026-12-01')).toEqual({
      host: '1.2.3.4:8080',
      username: 'user1',
      password: 'secret',
      expires: '2026-12-01',
    })
    expect(guessTemplate(parsePaste('1.2.3.4:8080:u:p').entries[0]!)).toBe('proxy')
    // the scheme stays in the address, so copying can offer the same format back
    expect(roles('SOCKS5://user1:secret@1.2.3.4:1080')).toEqual({
      host: 'socks5://1.2.3.4:1080',
      username: 'user1',
      password: 'secret',
    })
  })

  it('does not treat words glued to running text as labels', () => {
    const r = roles('账号 a@gmail.com 密码 Pw1 温馨提示 固定设备+稳定一个地区IP使用约7天')
    expect(r).toEqual({ account: 'a@gmail.com', password: 'Pw1' })
    expect(roles('账号 a@gmail.com 地区：美国')).toMatchObject({ region: '美国' })
  })

  it('parses bulk lines with mixed shapes', () => {
    const r = parsePaste('a1@gmail.com----Pw1----a1.rec@outlook.com\na2@gmail.com Pw2\n198.51.100.9:8001:pxuser:pxpass')
    expect(r.mode).toBe('bulk')
    expect(r.entries.map((e) => e.values.map((v) => v.role))).toEqual([
      ['account', 'password', 'recovery'],
      ['account', 'password'],
      ['host', 'username', 'password'],
    ])
  })

  it('keeps one value per line as a single entry', () => {
    const r = parsePaste('a@gmail.com\nPass123')
    expect(r.mode).toBe('single')
    expect(r.entries[0]!.values).toEqual([
      { role: 'account', value: 'a@gmail.com' },
      { role: 'password', value: 'Pass123' },
    ])
  })

  it('reads a copied proxy card back without losing a line', () => {
    const text =
      '地址: 198.51.100.7:9004\n用户名: demo-user\n密码: demo-pass\n过期时间: 2026-12-12 20:29:04\n带宽: 10 Mbps'
    const e = parsePaste(text).entries[0]!
    expect(e.rest).toBe('')
    expect(e.values).toEqual([
      { role: 'host', value: '198.51.100.7:9004', label: '地址', type: 'text' },
      { role: 'username', value: 'demo-user', label: '用户名', type: 'text' },
      { role: 'password', value: 'demo-pass', label: '密码', type: 'password' },
      { role: 'expires', value: '2026-12-12 20:29:04', label: '过期时间', type: 'date' },
      { value: '10 Mbps', label: '带宽', type: 'text' },
    ])
    expect(guessTemplate(e)).toBe('proxy')
    const card = entryToCard(e, 'proxy', 'zh')
    expect(card.fields.map((f) => [f.label, f.value])).toEqual([
      ['地址', '198.51.100.7:9004'],
      ['用户名', 'demo-user'],
      ['密码', 'demo-pass'],
      ['过期时间', '2026-12-12 20:29:04'],
      ['带宽', '10 Mbps'],
    ])
  })

  it('round-trips every template through copy card', () => {
    for (const id of ['google', 'apple', 'openai', 'website', 'apikey', 'server', 'wifi', 'bank', 'address']) {
      for (const locale of ['zh', 'en', 'ja']) {
        const card = createCard(id, locale)
        card.fields.forEach((f, i) => {
          f.value =
            f.type === 'email'
              ? `u${i}@example.com`
              : f.type === 'totp'
                ? 'JBSWY3DPEHPK3PXP'
                : f.type === 'url'
                  ? 'https://example.com'
                  : f.type === 'date'
                    ? '2027-01-02'
                    : f.role === 'host'
                      ? '10.0.0.1'
                      : `v${i} x`
        })
        const e = parsePaste(cardToText(card)).entries[0]!
        expect(e.rest, `${id}/${locale}`).toBe('')
        expect(guessTemplate(e), `${id}/${locale}`).toBe(id)
        const back = entryToCard(e, id, locale)
        expect(back.fields.map((f) => [f.label, f.value, f.type, f.role])).toEqual(
          card.fields.map((f) => [f.label, f.value, f.type, f.role]),
        )
      }
    }
  })

  it('tells a proxy address from a postal address', () => {
    const e = parsePaste('收件人: 王五\n地址: 北京市朝阳区某路 1 号\n3 单元 502').entries[0]!
    expect(e.values.find((v) => v.label === '地址')).toMatchObject({
      role: 'address',
      value: '北京市朝阳区某路 1 号\n3 单元 502',
    })
    expect(e.rest).toBe('')
  })

  it('keeps the time of a labelled expiry date in running text', () => {
    expect(roles('账号 a@gmail.com 到期 2026-12-12 20:29:04 备注')).toMatchObject({ expires: '2026-12-12 20:29:04' })
    expect(roles('代理 1.2.3.4:8080 用户名 u1 地址 5.6.7.8:1080')).toMatchObject({ host: '1.2.3.4:8080' })
  })

  it('does not read login pairs or URLs as labels', () => {
    const r = parsePaste('alice:secret1\nbob:secret2\ncarol:secret3')
    expect(r.entries[0]!.values.every((v) => !v.label)).toBe(true)
    expect(parsePaste('https://example.com/login\nuser1 pass1').entries[0]!.values[0]).toEqual({
      role: 'url',
      value: 'https://example.com/login',
    })
    // a sentence with a colon stays in notes
    expect(parsePaste('Email: a@b.com\n温馨提示：首次登录后，请修改密码。').entries[0]!.rest).toBe(
      '温馨提示：首次登录后，请修改密码。',
    )
  })

  const fields = (text: string) => parsePaste(text).entries[0]!.values.map((v) => [v.label, v.value, v.role])

  it('reads a block of key-value lines with mixed separators', () => {
    const e = parsePaste('a:a1\nb:b1\nc c1\nd d1\ne e1').entries[0]!
    expect(e.values.map((v) => [v.label, v.value])).toEqual([
      ['a', 'a1'],
      ['b', 'b1'],
      ['c', 'c1'],
      ['d', 'd1'],
      ['e', 'e1'],
    ])
    expect(e.rest).toBe('')
    expect(guessTemplate(e)).toBe('custom')
    expect(entryToCard(e, 'custom', 'en').fields.map((f) => f.label)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('reads the common key-value notations', () => {
    expect(fields('host=1.2.3.4:8080\nuser=bob\npass=s3cret')).toEqual([
      ['host', '1.2.3.4:8080', 'host'],
      ['user', 'bob', 'username'],
      ['pass', 's3cret', 'password'],
    ])
    expect(fields('账号：a@b.com\n密码：x1\n备注码：abc')).toEqual([
      ['账号', 'a@b.com', 'account'],
      ['密码', 'x1', 'password'],
      ['备注码', 'abc', undefined],
    ])
    expect(fields('【账号】a@b.com\n【密码】x1')).toEqual([
      ['账号', 'a@b.com', 'account'],
      ['密码', 'x1', 'password'],
    ])
    expect(fields('- **Email**: a@b.com\n- Password: x1\n1. Port: 22')).toEqual([
      ['Email', 'a@b.com', 'account'],
      ['Password', 'x1', 'password'],
      ['Port', '22', undefined],
    ])
    expect(fields('export API_KEY="sk-1"\nexport BASE_URL=\'https://api.example.com\'')).toEqual([
      ['API_KEY', 'sk-1', undefined],
      ['BASE_URL', 'https://api.example.com', 'url'],
    ])
    expect(fields('Region -> US\nPlan -> Pro')).toEqual([
      ['Region', 'US', 'region'],
      ['Plan', 'Pro', undefined],
    ])
    expect(fields('recovery_email: r@x.com\nrecoveryEmail2: s@x.com')[0]).toEqual([
      'recovery_email',
      'r@x.com',
      'recovery',
    ])
  })

  it('joins a separate proxy port into the address, and tells servers apart', () => {
    const e = parsePaste('IP: 1.2.3.4\n端口: 8080\n账号: u1\n密码: p1').entries[0]!
    expect(guessTemplate(e)).toBe('proxy')
    const card = entryToCard(e, 'proxy', 'zh')
    expect(card.fields.find((f) => f.role === 'host')!.value).toBe('1.2.3.4:8080')
    expect(card.fields.some((f) => f.label === '端口')).toBe(false)
    expect(card.fields.find((f) => f.role === 'username')!.value).toBe('u1')

    const s = parsePaste('服务器: 10.0.0.2\n端口: 22\n用户名: root').entries[0]!
    expect(guessTemplate(s)).toBe('server')
    expect(entryToCard(s, 'server', 'zh').fields.map((f) => [f.label, f.value])).toContainEqual(['端口', '22'])
  })

  it('splits several pairs on one line', () => {
    expect(fields('a=1; b=2; c=3')).toEqual([
      ['a', '1', undefined],
      ['b', '2', undefined],
      ['c', '3', undefined],
    ])
    expect(fields('Email:a@b.com Password:x1')).toEqual([
      ['Email', 'a@b.com', 'account'],
      ['Password', 'x1', 'password'],
    ])
  })

  it('reads JSON objects and arrays', () => {
    expect(
      fields('{"email": "a@b.com", "password": "x1", "proxy": {"host": "1.2.3.4:1080"}, "tags": ["a", "b"]}'),
    ).toEqual([
      ['email', 'a@b.com', 'account'],
      ['password', 'x1', 'password'],
      ['proxy.host', '1.2.3.4:1080', 'host'],
      ['tags', 'a, b', undefined],
    ])
    const r = parsePaste('[{"email": "a@b.com", "password": "1"}, {"email": "c@d.com", "password": "2"}]')
    expect(r.mode).toBe('bulk')
    expect(r.entries.map((e) => e.values.map((v) => v.value))).toEqual([
      ['a@b.com', '1'],
      ['c@d.com', '2'],
    ])
  })

  it('reads "copy all" back with its name and notes', () => {
    const text = 'My Google\n\n[Google]\n邮箱: a@gmail.com\n密码: x1\n\n首次登录 请改密码'
    const e = parsePaste(text).entries[0]!
    expect(e.name).toBe('My Google')
    expect(guessName(e)).toBe('My Google')
    expect(e.values.map((v) => v.role)).toEqual(['account', 'password'])
    expect(e.rest).toBe('首次登录 请改密码')
  })

  it('keeps plain login pairs as bulk records', () => {
    expect(parsePaste('alice secret1\nbob secret2').mode).toBe('bulk')
    expect(parsePaste('alice:secret1\nbob:secret2').entries[0]!.values.every((v) => !v.label)).toBe(true)
    expect(parsePaste('a@gmail.com\tpw1\nb@gmail.com\tpw2').mode).toBe('bulk')
  })

  it('returns nothing for empty input', () => {
    expect(parsePaste('   ').entries).toEqual([])
  })
})

describe('parsePaste: bulk lists and common formats', () => {
  /** Mode and one role → value map per entry (label for values without a role). */
  const table = (text: string) => {
    const r = parsePaste(text)
    return {
      mode: r.mode,
      rows: r.entries.map((e) => Object.fromEntries(e.values.map((v) => [v.role ?? v.label, v.value]))),
    }
  }
  const login = (n: number) => ({ account: `a${n}@gmail.com`, password: `pw${n}`, recovery: `r${n}@outlook.com` })

  it('reads a seller list with mixed delimiters and blank lines between rows', () => {
    const text = [
      'amy.demo01@gmail.com----Orbit!Ab12cd----JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PX',
      '',
      'ben.demo02@gmail.com | benpass22 | mfrggzdfmztwq2lknnwg23tpobyxe5lw',
      'cat.demo03@gmail.com----Orbit!xY77zz----GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
      '',
      '',
      'dan.demo04@gmail.com----Orbit!qq99Rt----KRSXG5BAMVZXI4TJNZTSA2LUEBZW64DJ',
    ].join('\n')
    expect(table(text)).toEqual({
      mode: 'bulk',
      rows: [
        { account: 'amy.demo01@gmail.com', password: 'Orbit!Ab12cd', totp: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PX' },
        { account: 'ben.demo02@gmail.com', password: 'benpass22', totp: 'mfrggzdfmztwq2lknnwg23tpobyxe5lw' },
        { account: 'cat.demo03@gmail.com', password: 'Orbit!xY77zz', totp: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' },
        { account: 'dan.demo04@gmail.com', password: 'Orbit!qq99Rt', totp: 'KRSXG5BAMVZXI4TJNZTSA2LUEBZW64DJ' },
      ],
    })
  })

  it.each([
    ['----', '----'],
    ['--', '--'],
    ['——', '——'],
    ['|', '|'],
    [' | ', ' | '],
    ['｜', '｜'],
    ['tab', '\t'],
    [';', ';'],
    ['；', '；'],
    [',', ','],
    ['，', '，'],
    [' / ', ' / '],
    [':', ':'],
    ['：', '：'],
    ['space', ' '],
    ['spaces', '   '],
  ])('splits bulk lines on %s', (_, d) => {
    const line = (n: number) => [`a${n}@gmail.com`, `pw${n}`, `r${n}@outlook.com`].join(d)
    expect(table(`${line(1)}\n${line(2)}`)).toEqual({ mode: 'bulk', rows: [login(1), login(2)] })
  })

  it('splits after an e-mail glued to the next value by "/" or "-"', () => {
    expect(table('a1@gmail.com/pw1/r1@outlook.com\na2@gmail.com/pw2/r2@outlook.com')).toEqual({
      mode: 'bulk',
      rows: [login(1), login(2)],
    })
    // a dash splits once: the password may have dashes of its own
    expect(table('a1@my-site.com-pass-1\na2@my-site.com-pass-2').rows).toEqual([
      { account: 'a1@my-site.com', password: 'pass-1' },
      { account: 'a2@my-site.com', password: 'pass-2' },
    ])
  })

  it('keeps a longer dash run as the delimiter when a password has dashes', () => {
    expect(table('a1@gmail.com----pass--1\na2@gmail.com----pass--2').rows).toEqual([
      { account: 'a1@gmail.com', password: 'pass--1' },
      { account: 'a2@gmail.com', password: 'pass--2' },
    ])
  })

  it('reads colon-separated logins as bulk records', () => {
    expect(table('alice:secret1\nbob:secret2\ncarol:secret3')).toEqual({
      mode: 'bulk',
      rows: [
        { account: 'alice', password: 'secret1' },
        { account: 'bob', password: 'secret2' },
        { account: 'carol', password: 'secret3' },
      ],
    })
  })

  it.each([
    ['1. ', '2. '],
    ['1、', '2、'],
    ['1) ', '2) '],
    ['(1) ', '(2) '],
    ['（1）', '（2）'],
    ['- ', '- '],
    ['• ', '• '],
    ['1\t', '2\t'],
    ['1----', '2----'],
    ['1 ', '2 '],
  ])('drops list numbering %j', (m1, m2) => {
    expect(table(`${m1}a1@gmail.com----pw1\n${m2}a2@gmail.com----pw2`).rows).toEqual([
      { account: 'a1@gmail.com', password: 'pw1' },
      { account: 'a2@gmail.com', password: 'pw2' },
    ])
  })

  it('keeps the time of a date in a delimited line', () => {
    expect(table('a1@gmail.com----pw1----2026-12-12 20:29:04').rows[0]).toEqual({
      account: 'a1@gmail.com',
      password: 'pw1',
      expires: '2026-12-12 20:29:04',
    })
    expect(table('1.2.3.4:8080 user1 secret 2026-12-01 10:00').rows[0]).toMatchObject({
      host: '1.2.3.4:8080',
      expires: '2026-12-01 10:00',
    })
  })

  it('keeps a phone number with spaces whole', () => {
    expect(table('a1@gmail.com pw1 +1 415 555 0100').rows[0]).toEqual({
      account: 'a1@gmail.com',
      password: 'pw1',
      phone: '+1 415 555 0100',
    })
    expect(table('+44 20 7946 0000').rows[0]).toEqual({ phone: '+44 20 7946 0000' })
  })

  it('does not take a long lower-case word for a 2FA key', () => {
    expect(table('a1@gmail.com----correcthorsebatterystaple').rows[0]).toEqual({
      account: 'a1@gmail.com',
      password: 'correcthorsebatterystaple',
    })
  })

  it('reads an otpauth URI inside a line', () => {
    expect(table('a1@gmail.com----pw1----otpauth://totp/x?secret=JBSWY3DPEHPK3PXP').rows[0]).toEqual({
      account: 'a1@gmail.com',
      password: 'pw1',
      totp: 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP',
    })
  })

  describe('header rows', () => {
    it('maps columns by a header row', () => {
      const r = parsePaste(
        '邮箱----密码----辅助邮箱----2FA\n' +
          'a1@gmail.com----pw1----r1@outlook.com----JBSWY3DPEHPK3PXP\n' +
          'a2@gmail.com----pw2----r2@outlook.com----JBSWY3DPEHPK3PXQ',
      )
      expect(r.mode).toBe('bulk')
      expect(r.entries.map((e) => e.values.map((v) => [v.label, v.role, v.value]))).toEqual([
        [
          ['邮箱', 'account', 'a1@gmail.com'],
          ['密码', 'password', 'pw1'],
          ['辅助邮箱', 'recovery', 'r1@outlook.com'],
          ['2FA', 'totp', 'JBSWY3DPEHPK3PXP'],
        ],
        [
          ['邮箱', 'account', 'a2@gmail.com'],
          ['密码', 'password', 'pw2'],
          ['辅助邮箱', 'recovery', 'r2@outlook.com'],
          ['2FA', 'totp', 'JBSWY3DPEHPK3PXQ'],
        ],
      ])
    })

    it('reads CSV with quotes and empty cells', () => {
      expect(
        table('email,password,recovery\n"a1@gmail.com","p,w1",r1@outlook.com\na2@gmail.com,,r2@outlook.com'),
      ).toEqual({
        mode: 'bulk',
        rows: [
          { account: 'a1@gmail.com', password: 'p,w1', recovery: 'r1@outlook.com' },
          { account: 'a2@gmail.com', recovery: 'r2@outlook.com' },
        ],
      })
    })

    it('reads a Markdown table', () => {
      expect(
        table(
          '| Email | Password | 2FA |\n| --- | :---: | --- |\n' +
            '| a1@gmail.com | pw1 | JBSWY3DPEHPK3PXP |\n| a2@gmail.com | pw2 | JBSWY3DPEHPK3PXQ |',
        ),
      ).toEqual({
        mode: 'bulk',
        rows: [
          { account: 'a1@gmail.com', password: 'pw1', totp: 'JBSWY3DPEHPK3PXP' },
          { account: 'a2@gmail.com', password: 'pw2', totp: 'JBSWY3DPEHPK3PXQ' },
        ],
      })
    })

    it('reads a "格式：" line as the header', () => {
      expect(
        table(
          '格式：账号----密码----辅助邮箱\na1@gmail.com----pw1----r1@outlook.com\na2@gmail.com----pw2----r2@outlook.com',
        ),
      ).toEqual({ mode: 'bulk', rows: [login(1), login(2)] })
      expect(
        table(
          '账号格式: 账号----密码----辅助邮箱\na1@gmail.com----pw1----r1@outlook.com\na2@gmail.com----pw2----r2@outlook.com',
        ),
      ).toEqual({ mode: 'bulk', rows: [login(1), login(2)] })
    })

    it('trusts the header over the value shape', () => {
      expect(table('username,password,email\nbob,13800138000,bob@example.com')).toEqual({
        mode: 'single',
        rows: [{ username: 'bob', password: '13800138000', account: 'bob@example.com' }],
      })
      expect(table('user pass\nalice secret1\nbob secret2').rows).toEqual([
        { username: 'alice', password: 'secret1' },
        { username: 'bob', password: 'secret2' },
      ])
    })

    it('keeps unknown columns as fields under the header label', () => {
      expect(table('邮箱,密码,备注\na1@gmail.com,pw1,老号\na2@gmail.com,pw2,新号').rows).toEqual([
        { account: 'a1@gmail.com', password: 'pw1', 备注: '老号' },
        { account: 'a2@gmail.com', password: 'pw2', 备注: '新号' },
      ])
    })
  })

  describe('records spread over several lines', () => {
    it('splits repeated key-value blocks into records', () => {
      const blocks =
        '账号：a1@gmail.com\n密码：pw1\n辅助邮箱：r1@outlook.com\n\n账号：a2@gmail.com\n密码：pw2\n辅助邮箱：r2@outlook.com'
      expect(table(blocks)).toEqual({ mode: 'bulk', rows: [login(1), login(2)] })
      expect(parsePaste(blocks).entries[1]!.values[0]).toMatchObject({ label: '账号', role: 'account' })
      // without blank lines, the repeated label starts the next record
      expect(table('Email: a1@gmail.com\nPassword: pw1\nEmail: a2@gmail.com\nPassword: pw2')).toEqual({
        mode: 'bulk',
        rows: [
          { account: 'a1@gmail.com', password: 'pw1' },
          { account: 'a2@gmail.com', password: 'pw2' },
        ],
      })
    })

    it('splits proxies given as key-value blocks', () => {
      const r = parsePaste('IP: 1.2.3.4\n端口: 8080\n\nIP: 1.2.3.5\n端口: 8081')
      expect(r.mode).toBe('bulk')
      expect(r.entries.map((e) => entryToCard(e, guessTemplate(e), 'zh').fields[0]!.value)).toEqual([
        '1.2.3.4:8080',
        '1.2.3.5:8081',
      ])
    })

    it('splits labelled records, one per line', () => {
      expect(table('账号 a1@gmail.com 密码 pw1\n账号 a2@gmail.com 密码 pw2')).toEqual({
        mode: 'bulk',
        rows: [
          { account: 'a1@gmail.com', password: 'pw1' },
          { account: 'a2@gmail.com', password: 'pw2' },
        ],
      })
      expect(table('账号:a1@gmail.com 密码:pw1\n账号:a2@gmail.com 密码:pw2').mode).toBe('bulk')
    })

    it('reads blocks of one value per line, separated by blank lines', () => {
      expect(table('a1@gmail.com\npw1\nr1@outlook.com\n\na2@gmail.com\npw2\nr2@outlook.com')).toEqual({
        mode: 'bulk',
        rows: [login(1), login(2)],
      })
      // a 2FA key on the line after its login
      expect(
        table('a1@gmail.com----pw1\nJBSWY3DPEHPK3PXP\na2@gmail.com----pw2\nJBSWY3DPEHPK3PXQ').rows.map((r) => r.totp),
      ).toEqual(['JBSWY3DPEHPK3PXP', 'JBSWY3DPEHPK3PXQ'])
    })

    it('reads a list of e-mails as one account each', () => {
      expect(table('a1@gmail.com\na2@gmail.com\na3@gmail.com')).toEqual({
        mode: 'bulk',
        rows: [{ account: 'a1@gmail.com' }, { account: 'a2@gmail.com' }, { account: 'a3@gmail.com' }],
      })
    })

    it('keeps one record and its notes together', () => {
      expect(table('a@gmail.com\nr@outlook.com')).toEqual({
        mode: 'single',
        rows: [{ account: 'a@gmail.com', recovery: 'r@outlook.com' }],
      })
      const e = parsePaste('a@gmail.com\nPass123\n\n首次登录请修改密码').entries
      expect(e).toHaveLength(1)
      expect(e[0]!.rest).toBe('首次登录请修改密码')
      // labels shared by two values of one record ("代理" and "地址" are both hosts) don't split it
      expect(parsePaste('代理 1.2.3.4:8080 用户名 u1 地址 5.6.7.8:1080').mode).toBe('single')
    })

    it('keeps a title line above a list as notes of the first entry', () => {
      const r = parsePaste('以下是账号：\na1@gmail.com----pw1\na2@gmail.com----pw2')
      expect(r.mode).toBe('bulk')
      expect(r.entries.map((e) => e.values.map((v) => v.value))).toEqual([
        ['a1@gmail.com', 'pw1'],
        ['a2@gmail.com', 'pw2'],
      ])
      expect(r.entries[0]!.rest).toBe('以下是账号：')
    })

    it('reads a label alone on its line with the value on the next', () => {
      expect(table('账号\na1@gmail.com\n密码\npw1')).toEqual({
        mode: 'single',
        rows: [{ account: 'a1@gmail.com', password: 'pw1' }],
      })
    })

    it('keeps every line of a message', () => {
      const e = parsePaste('您好，您的账号信息如下：\n账号：a@gmail.com\n密码：Pw1\n\n请妥善保管。').entries[0]!
      expect(e.values.map((v) => v.role)).toEqual(['account', 'password'])
      expect(e.rest).toBe('您好，您的账号信息如下：\n请妥善保管。')
    })

    it('keeps a copied item with several cards as one entry', () => {
      const text =
        'My Google\n\n[Google]\n邮箱: a@gmail.com\n密码: x1\n\n[代理]\n地址: 1.2.3.4:8080\n用户名: u1\n密码: p1'
      const r = parsePaste(text)
      expect(r.mode).toBe('single')
      expect(r.entries[0]!.name).toBe('My Google')
    })
  })

  describe('proxies', () => {
    it.each([
      ['user1:secret:1.2.3.4:8080', '1.2.3.4:8080'],
      ['1.2.3.4:8080@user1:secret', '1.2.3.4:8080'],
      ['1.2.3.4|8080|user1|secret', '1.2.3.4:8080'],
      ['1.2.3.4 8080 user1 secret', '1.2.3.4:8080'],
      ['1.2.3.4----8080----user1----secret', '1.2.3.4:8080'],
      ['socks5://1.2.3.4:1080:user1:secret', 'socks5://1.2.3.4:1080'],
      ['gate.example.net:7000:user1:secret', 'gate.example.net:7000'],
    ])('reads %s', (text, host) => {
      expect(table(text).rows[0]).toEqual({ host, username: 'user1', password: 'secret' })
    })

    it('does not read the words "user" or "pass" inside a proxy as labels', () => {
      expect(table('1.2.3.4:8080:user:pass').rows[0]).toEqual({
        host: '1.2.3.4:8080',
        username: 'user',
        password: 'pass',
      })
    })

    it('decodes credentials in a proxy URI', () => {
      expect(table('socks5://us%40er:p%3Ass@1.2.3.4:1080').rows[0]).toEqual({
        host: 'socks5://1.2.3.4:1080',
        username: 'us@er',
        password: 'p:ss',
      })
    })

    it('reads a list of bare proxies as one proxy each', () => {
      expect(table('1.2.3.4:8080\n1.2.3.5:8080\nsocks5://1.2.3.6:1080')).toEqual({
        mode: 'bulk',
        rows: [{ host: '1.2.3.4:8080' }, { host: '1.2.3.5:8080' }, { host: 'socks5://1.2.3.6:1080' }],
      })
    })
  })

  describe('tokens', () => {
    // Fake values in the shapes sellers hand out with an account.
    const REFRESH = '1//0gDemoOnlyCgYIARAAGAQSNwF-L9IrNotARealToken_ForTests0123456789abcdefGHIJKLmnop'
    const GITHUB = 'ghu_FakeTokenForTestsOnly'.padEnd(40, '0')
    const KEY = 'abcd efgh ijkl mnop qrst uvwx yz23 4567'

    it('keeps an OAuth refresh token after a login as a secret field', () => {
      const r = parsePaste(`a1@gmail.com----Orbit545#----${KEY}----${REFRESH}`)
      expect(r.mode).toBe('single')
      expect(r.entries[0]).toEqual({
        values: [
          { role: 'account', value: 'a1@gmail.com' },
          { role: 'password', value: 'Orbit545#' },
          { role: 'totp', value: 'abcdefghijklmnopqrstuvwxyz234567' },
          { label: 'Refresh Token', value: REFRESH, type: 'password' },
        ],
        rest: '',
      })
      expect(guessTemplate(r.entries[0]!)).toBe('google')
      const line = (n: number) => `a${n}@gmail.com----pw${n}----${KEY}----${REFRESH}`
      expect(table(`${line(1)}\n\n${line(2)}`).rows.map((row) => row['Refresh Token'])).toEqual([REFRESH, REFRESH])
      expect(table(`demo-dev01----pw1----${GITHUB}`).rows[0]).toEqual({
        account: 'demo-dev01',
        password: 'pw1',
        Token: GITHUB,
      })
    })

    it('splits colon lines whose 2FA key is written in groups', () => {
      const line = (n: number) => `a${n}@gmail.com:Orbit6023${n}:${KEY}:${REFRESH}`
      expect(table(`${line(1)}\n${line(2)}`)).toEqual({
        mode: 'bulk',
        rows: [1, 2].map((n) => ({
          account: `a${n}@gmail.com`,
          password: `Orbit6023${n}`,
          totp: 'abcdefghijklmnopqrstuvwxyz234567',
          'Refresh Token': REFRESH,
        })),
      })
    })

    it('reads an app password and a country after a Google login', () => {
      expect(
        table(
          'a1.demo@gmail.com:C9MrDemo#w:r-1.demo@hotmail.co.uk:JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP:abcdefghijklmnop:United States',
        ),
      ).toEqual({
        mode: 'single',
        rows: [
          {
            account: 'a1.demo@gmail.com',
            password: 'C9MrDemo#w',
            recovery: 'r-1.demo@hotmail.co.uk',
            totp: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
            'App Password': 'abcdefghijklmnop',
            region: 'United States',
          },
        ],
      })
      const app = { label: 'App Password', value: 'abcdefghijklmnop', type: 'password' }
      const e = parsePaste('a1@gmail.com----pw1----abcd efgh ijkl mnop').entries[0]!
      expect(e.values.at(-1)).toEqual(app)
      // a copied card keeps it a secret, under the label the card shows
      expect(parsePaste(cardToText(entryToCard(e, 'google', 'zh'))).entries[0]!.values.at(-1)).toEqual({
        ...app,
        label: '应用专用密码',
      })
      // a country in English or Chinese, or its code, once the login is filled
      expect(table('a1@gmail.com----pw1----美国').rows[0]).toMatchObject({ region: '美国' })
      expect(table('a1@gmail.com----pw1----r1@outlook.com----US').rows[0]).toMatchObject({ region: 'US' })
      // a word that could be a country is still the password when the password is missing
      expect(table('a1@gmail.com----Jordan').rows[0]).toEqual({ account: 'a1@gmail.com', password: 'Jordan' })
    })

    it('names the secret fields in the language of the card', () => {
      const e = parsePaste(`a1@gmail.com----pw1----abcd efgh ijkl mnop----${REFRESH}`).entries[0]!
      const labels = (locale: string) => entryToCard(e, 'google', locale).fields.map((f) => f.label)
      expect(labels('zh')).toEqual(['邮箱', '密码', '应用专用密码', '刷新令牌'])
      expect(labels('en')).toEqual(['Email', 'Password', 'App Password', 'Refresh Token'])
      const gh = parsePaste(`demo-dev01----pw1----${GITHUB}`).entries[0]!
      expect(entryToCard(gh, 'website', 'zh').fields.at(-1)).toMatchObject({ label: '令牌', type: 'password' })
      // the English spelling still reads back as a secret
      expect(parsePaste('Email: a1@gmail.com\nRefresh Token: x1\n令牌: x2').entries[0]!.values.slice(1)).toEqual([
        { label: 'Refresh Token', value: 'x1', type: 'password' },
        { label: '令牌', value: 'x2', type: 'password' },
      ])
    })

    it('keeps "--" inside a token when the line is cut at colons', () => {
      const token = '1//04Demo--OnlyCgYIARAAGAQSSQF-L9IrFake_ValueForTests'
      expect(table(`a1@gmail.com:pw1:JBSWY3DPEHPK3PXP:${token}`).rows[0]).toEqual({
        account: 'a1@gmail.com',
        password: 'pw1',
        totp: 'JBSWY3DPEHPK3PXP',
        'Refresh Token': token,
      })
      expect(table('a1@gmail.com:pass--1:r1@outlook.com').rows[0]).toEqual({
        account: 'a1@gmail.com',
        password: 'pass--1',
        recovery: 'r1@outlook.com',
      })
      // a dash run that cuts more values than the colons is still the delimiter
      expect(table('a1@gmail.com--pw1--10:30').rows[0]).toMatchObject({ account: 'a1@gmail.com', password: 'pw1' })
    })

    it('reads a token back from a copied card as a secret', () => {
      // Real refresh tokens run to 127 characters or more.
      const long = `${REFRESH}${'x'.repeat(60)}`
      const e = parsePaste(`a1@gmail.com----pw1----${long}`).entries[0]!
      const back = parsePaste(cardToText(entryToCard(e, 'google', 'zh'))).entries[0]!
      expect(back.rest).toBe('')
      expect(back.values.at(-1)).toEqual({ label: '刷新令牌', value: long, type: 'password' })
      // A label that names a token or a secret makes its value one, whatever it looks like.
      expect(
        parsePaste('access_token: opaque-value-1\nclient_secret: opaque-value-2\ntoken_type: Bearer').entries[0]!
          .values,
      ).toEqual([
        { label: 'access_token', value: 'opaque-value-1', type: 'password' },
        { label: 'client_secret', value: 'opaque-value-2', type: 'password' },
        { label: 'token_type', value: 'Bearer', type: 'text' },
      ])
    })
  })

  describe('JSON among other lines', () => {
    const GITHUB = 'ghu_FakeTokenForTestsOnly'.padEnd(40, '0')
    const tokenFile = (login: string) =>
      `{"type":"github_oauth","oauth_token":"${GITHUB}","expected_login":"${login}","expected_plan":"individual_max"}`

    it('adds the keys of a JSON object to the record on the line above it', () => {
      const r = parsePaste(`demo-dev01----2oMx&yZ*+L@8----JBSWY3DPEHPK3PXP  \n${tokenFile('demo-dev01')}`)
      expect(r.mode).toBe('single')
      const e = r.entries[0]!
      expect(e.values).toEqual([
        { role: 'account', value: 'demo-dev01' },
        { role: 'password', value: '2oMx&yZ*+L@8' },
        { role: 'totp', value: 'JBSWY3DPEHPK3PXP' },
        { label: 'type', value: 'github_oauth', type: 'text' },
        { label: 'oauth_token', value: GITHUB, type: 'password' },
        { label: 'expected_login', value: 'demo-dev01', type: 'text' },
        { label: 'expected_plan', value: 'individual_max', type: 'text' },
      ])
      expect(e.rest).toBe('')
      expect(guessTemplate(e)).toBe('website')
      expect(guessName(e)).toBe('demo-dev01')
    })

    it('splits records that each have a JSON object under them', () => {
      const r = parsePaste(
        `demo-dev01----pw1----JBSWY3DPEHPK3PXP\n${tokenFile('demo-dev01')}\n\n` +
          `demo-dev02----pw2----JBSWY3DPEHPK3PXQ\n{\n  "oauth_token": "${GITHUB}"\n}`,
      )
      expect(r.mode).toBe('bulk')
      expect(r.entries.map((e) => e.values.map((v) => v.role ?? v.label))).toEqual([
        ['account', 'password', 'totp', 'type', 'oauth_token', 'expected_login', 'expected_plan'],
        ['account', 'password', 'totp', 'oauth_token'],
      ])
    })

    it('reads one JSON object per line as one record each', () => {
      expect(
        table('{"email": "a1@gmail.com", "password": "pw1"}\n{"email": "a2@gmail.com", "password": "pw2"}'),
      ).toEqual({
        mode: 'bulk',
        rows: [
          { account: 'a1@gmail.com', password: 'pw1' },
          { account: 'a2@gmail.com', password: 'pw2' },
        ],
      })
    })

    it('keeps a JSON value that repeats a role under its own label', () => {
      expect(
        parsePaste('a1@gmail.com----pw1\n{"email": "a1@gmail.com", "password": "pw9"}').entries[0]!.values,
      ).toEqual([
        { role: 'account', value: 'a1@gmail.com' },
        { role: 'password', value: 'pw1' },
        { label: 'password', value: 'pw9', type: 'password' },
      ])
    })
  })

  describe('2FA keys', () => {
    it('reads a key written in groups', () => {
      expect(table('JBSW Y3DP EHPK 3PXP').rows[0]).toEqual({ totp: 'JBSWY3DPEHPK3PXP' })
      expect(table('a1@gmail.com pw1 abcd efgh ijkl mnop qrst uvwx yz23 4567').rows[0]).toEqual({
        account: 'a1@gmail.com',
        password: 'pw1',
        totp: 'abcdefghijklmnopqrstuvwxyz234567',
      })
    })
  })
})

describe('entryToCard', () => {
  it('fills template slots and appends extras', () => {
    const entry = parsePaste('a@gmail.com----pw----+1 415 555 0100').entries[0]!
    const card = entryToCard(entry, 'google', 'zh')
    const byRole = Object.fromEntries(card.fields.map((f) => [f.role, f.value]))
    expect(byRole).toMatchObject({ account: 'a@gmail.com', password: 'pw', phone: '+1 415 555 0100' })
    expect(card.title).toBe('Google')
  })

  it('maps username onto an account slot when the template has no username', () => {
    const entry = { values: [{ role: 'username' as const, value: 'bob' }], rest: '' }
    const card = entryToCard(entry, 'website', 'en')
    expect(card.fields.find((f) => f.role === 'account')!.value).toBe('bob')
  })

  it('drops the template slots the paste left empty, in template order', () => {
    const entry = parsePaste('a@gmail.com----pw').entries[0]!
    const card = entryToCard(entry, 'google', 'zh')
    expect(card.fields.map((f) => [f.role, f.value])).toEqual([
      ['account', 'a@gmail.com'],
      ['password', 'pw'],
    ])
  })

  it('keeps the whole template when nothing was recognised', () => {
    const card = entryToCard({ values: [], rest: '随便一段话' }, 'bank', 'zh')
    expect(card.fields.map((f) => f.label)).toEqual(['银行', '卡号', '持卡人', '有效期', 'CVV', '取款密码', '手机号'])
  })

  it('custom cards only contain parsed values', () => {
    const entry = { values: [{ role: 'phone' as const, value: '+44 20 7946 0000' }], rest: '' }
    const card = entryToCard(entry, 'custom', 'en')
    expect(card.fields).toHaveLength(1)
    expect(card.fields[0]).toMatchObject({ label: 'Phone', type: 'phone' })
  })
})
