import { textToDoc } from './doc'
import { LOCALES, type Localized, pick } from './i18n'
import { DRIVE_TRANSLATIONS } from './locales'
import type { Card, FieldRole, FieldType } from './schema'
import { CUSTOM_TEMPLATE_ID, createCard, createField, ROLE_DEFAULTS, TEMPLATES } from './templates'
import { isTotpSecret } from './totp'

/**
 * Smart paste: turns whatever a message / a colleague / a seller / an old note gave you
 * into structured values.
 *
 * Supported shapes:
 *   1. Labelled text   "账号 a@gmail.com 密码 xyz 辅助邮箱 b@x.com 温馨提示 …"
 *   2. Delimited line  "a@gmail.com----xyz----b@x.com----JBSWY3DPEHPK3PXP", or with "--", "——", "|", tab, ";", ",",
 *                      " / ", ":" or spaces (ASCII or full width). The values are told apart by their shape.
 *   3. Bulk            many delimited lines → one entry per line. A header row ("邮箱----密码----2FA", CSV, a
 *                      Markdown table, "格式：账号----密码") names the columns, and then the header decides.
 *   4. Loose tokens    "a@gmail.com xyz"
 *   5. One field per line, "Label: value", which is also what "copy card" produces.
 *      The whole rest of the line is the value, and labels without a role still become fields.
 *      When the record's first label (or its account / host label) comes again, the next record starts.
 *   6. Blocks of one value per line, separated by blank lines → one entry per block.
 *   7. JSON: the whole text, one object per line, or an object under a record's line, whose keys join that record.
 * Tokens ("1//0…", "ghu_…") become secret fields of their own.
 */

export interface ParsedValue {
  /** Absent for a labelled value that has no known role ("带宽: 10 Mbps"). It becomes a field of its own. */
  role?: FieldRole
  value: string
  /** The label the value was pasted with, on "Label: value" lines and under a header row. */
  label?: string
  type?: FieldType
}

export interface ParsedEntry {
  values: ParsedValue[]
  /** Text that couldn't be assigned to a field. Goes to notes. */
  rest: string
  /** Item name, when the text says it (the first line of "copy all"). */
  name?: string
}

export interface PasteResult {
  mode: 'single' | 'bulk'
  entries: ParsedEntry[]
}

// --- value classifiers -------------------------------------------------------

// The domain ends in a letter TLD, so "a@gmail.com----pw" or "a@gmail.com:pw" is not one address.
const EMAIL = /^[\p{L}\p{N}._%+'-]+@(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}{2,}$/u
const URL_RE = /^https?:\/\/\S+$/i
const IPV4 = String.raw`(?:\d{1,3}\.){3}\d{1,3}`
const HOST = String.raw`(?:${IPV4}|[a-z0-9-]+(?:\.[a-z0-9-]+)+)`
const HOST_PORT = new RegExp(String.raw`^${HOST}(?::\d{2,5})?$`, 'i')
const IPV4_ONLY = new RegExp(`^${IPV4}$`)
const DOMAIN_ONLY = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i
const PORT = /^\d{2,5}$/
// The scheme (socks5://, http://) is captured so the address keeps it.
const SCHEME = String.raw`(?:([a-z][a-z0-9+.-]*):\/\/)?`
// host:port:user:pass (the password may contain colons)
const PROXY_COMBO = new RegExp(String.raw`^${SCHEME}(${HOST}):(\d{2,5}):([^:\s]+):(\S+)$`, 'i')
// user:pass@host:port
const PROXY_AT = new RegExp(String.raw`^${SCHEME}([^:\s@/]+):([^\s@]+)@(${HOST}):(\d{2,5})\/?$`, 'i')
// host:port@user:pass
const PROXY_AT_REVERSED = new RegExp(String.raw`^${SCHEME}(${HOST}):(\d{2,5})@([^:\s@]+):(\S+)$`, 'i')
// user:pass:host:port
const PROXY_COMBO_REVERSED = new RegExp(String.raw`^([^:\s@/]+):([^:\s@/]+):(${HOST}):(\d{2,5})$`, 'i')
// An address without credentials. "http://host:port" stays a URL.
const SOCKS_URI = new RegExp(String.raw`^socks[45]?[ah]?:\/\/${HOST}:\d{2,5}\/?$`, 'i')
const DATE = /^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?$/
const TIME = /^\d{1,2}:\d{2}(?::\d{2})?$/
const DATE_TIME = /^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/
// A time following a labelled date: "过期时间 2026-12-12 20:29:04".
const TIME_AFTER = /^[ \tT]+(\d{1,2}:\d{2}(?::\d{2})?)(?![\d:])/
const CJK = /[　-〿㐀-鿿＀-￯]/

function isPhone(v: string) {
  if (!/^\+?[\d\s\-().]{7,22}$/.test(v)) return false
  const digits = v.replace(/\D/g, '').length
  return digits >= 7 && digits <= 15
}

/** Upper- or lower-case base32 of at least 16 chars, optionally grouped by spaces. */
function looksLikeTotp(v: string) {
  if (/^otpauth:\/\//i.test(v)) return true
  const compact = v.replace(/\s/g, '')
  if (compact.length < 16) return false
  // Lower case needs a digit: "correcthorsebatterystaple" is a password, not a key.
  if (!/^[A-Z2-7]+$/.test(compact) && !(/^[a-z2-7]+$/.test(compact) && /\d/.test(compact))) return false
  return isTotpSecret(compact)
}

/**
 * Tokens that sellers hand out with an account, by shape, and the label of the field they get. They are secrets,
 * so the field is a password field (masked, out of the search index), not notes.
 */
const TOKENS: Array<[RegExp, string]> = [
  // Google OAuth refresh token
  [/^1\/\/0[\w-]{20,}$/, 'Refresh Token'],
  // GitHub: ghp_ personal, gho_ OAuth, ghu_ user-to-server, ghs_ server-to-server, ghr_ refresh, github_pat_
  [/^(?:gh[oprsu]_[A-Za-z0-9]{30,}|github_pat_\w{30,})$/, 'Token'],
]
const tokenLabel = (v: string) => TOKENS.find(([re]) => re.test(v))?.[1]

// A Google app password: 16 lower-case letters, shown in groups of four.
const APP_PASSWORD = /^[a-z]{4}(?: ?[a-z]{4}){3}$/
const APP_PASSWORD_LABEL = 'App Password'

/**
 * What the secret fields above are called on a card. A parsed value carries the English spelling; `entryToCard`
 * writes the one of the card's language, and both read back as secrets.
 */
const SECRET_FIELD_LABELS: Record<string, Localized> = {
  'Refresh Token': { zh: '刷新令牌', en: 'Refresh Token' },
  Token: { zh: '令牌', en: 'Token' },
  [APP_PASSWORD_LABEL]: { zh: '应用专用密码', en: 'App Password' },
}

/** A pasted label as a card in `locale` shows it ("Refresh Token" → "刷新令牌"). Other labels stay as written. */
export function pastedLabel(label: string, locale: string): string {
  const l = SECRET_FIELD_LABELS[label]
  return l ? pick(l, locale) : label
}

let regionNames: { names: Set<string>; codes: Set<string> } | undefined

/** "United States", "美国", "美國", "US", "USA", "UK": a country or region, in English or Chinese, or its code. */
function isCountry(v: string): boolean {
  if (!regionNames) {
    const names = new Set(['usa', 'uk'])
    const codes = new Set(['UK'])
    const display = ['en', 'zh', 'zh-Hant'].map((l) => new Intl.DisplayNames([l], { type: 'region' }))
    for (let a = 65; a <= 90; a++) {
      for (let b = 65; b <= 90; b++) {
        const code = String.fromCharCode(a, b)
        // Unknown codes come back as they are.
        if (display[0]!.of(code) === code) continue
        codes.add(code)
        for (const d of display) names.add(d.of(code)!.toLowerCase())
      }
    }
    regionNames = { names, codes }
  }
  return regionNames.codes.has(v) || regionNames.names.has(v.toLowerCase())
}

function decode(s: string) {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

interface ProxyShape {
  host: string
  username: string
  password: string
}

/** A proxy and its login on one line, in the shapes sellers and proxy tools write. */
function proxyShape(v: string): ProxyShape | null {
  const scheme = (s: string | undefined) => (s ? `${s.toLowerCase()}://` : '')
  let m = v.match(PROXY_COMBO)
  if (m) return { host: `${scheme(m[1])}${m[2]}:${m[3]}`, username: m[4]!, password: m[5]! }
  m = v.match(PROXY_AT)
  if (m) {
    // URI forms percent-encode the credentials (see formatProxy).
    const d = m[1] ? decode : (s: string) => s
    return { host: `${scheme(m[1])}${m[4]}:${m[5]}`, username: d(m[2]!), password: d(m[3]!) }
  }
  m = v.match(PROXY_AT_REVERSED)
  if (m) return { host: `${scheme(m[1])}${m[2]}:${m[3]}`, username: m[4]!, password: m[5]! }
  m = v.match(PROXY_COMBO_REVERSED)
  if (m) return { host: `${m[3]}:${m[4]}`, username: m[1]!, password: m[2]! }
  return null
}

function isHost(v: string) {
  if (SOCKS_URI.test(v)) return true
  return HOST_PORT.test(v) && /\d/.test(v) && (v.includes(':') || IPV4_ONLY.test(v))
}

type Kind = 'email' | 'url' | 'totp' | 'token' | 'proxy' | 'host' | 'phone' | 'date' | 'plain'

function classify(v: string): Kind {
  if (proxyShape(v)) return 'proxy'
  if (EMAIL.test(v)) return 'email'
  if (URL_RE.test(v)) return 'url'
  if (DATE_TIME.test(v)) return 'date'
  if (isHost(v)) return 'host'
  if (tokenLabel(v)) return 'token'
  if (looksLikeTotp(v)) return 'totp'
  if (isPhone(v)) return 'phone'
  return 'plain'
}

/** One line of a paste: the line as written and the values it splits into. */
interface Row {
  line: string
  tokens: string[]
}

/** Assigns roles to unlabelled values based on their shape and order. */
function assignByShape(rows: Row[]): ParsedEntry {
  const values: ParsedValue[] = []
  const rest: string[] = []
  const has = (role: FieldRole) => values.some((v) => v.role === role)
  const add = (role: FieldRole, value: string) => values.push({ role, value })

  for (const row of rows) {
    const before = values.length
    const left: string[] = []
    for (const token of row.tokens) {
      const v = token.trim()
      if (!v) continue
      switch (classify(v)) {
        case 'email':
          if (!has('account')) add('account', v)
          else if (!has('recovery')) add('recovery', v)
          else left.push(v)
          break
        case 'url':
          has('url') ? left.push(v) : add('url', v)
          break
        case 'totp':
          has('totp') ? left.push(v) : add('totp', v.replace(/\s/g, ''))
          break
        case 'token':
          values.push({ value: v, label: tokenLabel(v)!, type: 'password' })
          break
        case 'proxy': {
          if (has('host')) {
            left.push(v)
            break
          }
          const p = proxyShape(v)!
          add('host', p.host)
          add('username', p.username)
          add('password', p.password)
          break
        }
        case 'host': {
          if (has('host')) {
            left.push(v)
            break
          }
          // "user pass 1.2.3.4:8080": the login in front of a proxy address is its username.
          const login = values.find((x) => x.role === 'account' && !EMAIL.test(x.value))
          if (login && !has('username')) login.role = 'username'
          add('host', v)
          break
        }
        case 'date':
          has('expires') ? left.push(v) : add('expires', v)
          break
        case 'phone': {
          // A bare number right after a login is more likely a password.
          const slot = plainSlot(has)
          if (!v.startsWith('+') && slot && slot !== 'account') add(slot, v)
          else if (!has('phone')) add('phone', v)
          else left.push(v)
          break
        }
        default: {
          // Once the login is filled, a country is its region and 16 letters are its app password.
          const slot = CJK.test(v) ? null : plainSlot(has)
          if (slot) add(slot, v)
          else if (!has('region') && isCountry(v)) add('region', v)
          else if (APP_PASSWORD.test(v)) {
            values.push({ value: v.replace(/ /g, ''), label: APP_PASSWORD_LABEL, type: 'password' })
          } else left.push(v)
        }
      }
    }
    // A line where nothing was recognised is a note; keep it as it was written.
    if (values.length === before) rest.push(row.line)
    else if (left.length) rest.push(left.join(' '))
  }
  return { values, rest: tidy(rest.join('\n')) }
}

/**
 * Where an unremarkable token goes, given what we have so far:
 *   proxy:   host → username → password
 *   account: account → password
 */
function plainSlot(has: (role: FieldRole) => boolean): FieldRole | null {
  if (has('host')) {
    if (!has('username')) return 'username'
    if (!has('password')) return 'password'
    return null
  }
  if (!has('account')) return 'account'
  if (!has('password')) return 'password'
  return null
}

// --- labelled text -----------------------------------------------------------

const LABELS: Array<[FieldRole, string[]]> = [
  ['recovery', ['辅助邮箱', '辅邮', '备用邮箱', '恢复邮箱', '救援邮箱', 'recovery email', 'recovery', 'backup email']],
  [
    'totp',
    ['2fa密钥', '2fa', '二步验证', '两步验证', '二次验证', '验证器密钥', '谷歌验证器', 'totp', 'secret', '密钥'],
  ],
  ['password', ['密码', 'password', 'passwd', 'pwd', 'pass']],
  [
    'account',
    [
      '账号',
      '帐号',
      '账户',
      '帐户',
      '邮箱地址',
      '邮箱',
      'apple id',
      'email address',
      'email',
      'e-mail',
      'account',
      'login',
      'mail',
    ],
  ],
  ['username', ['用户名', 'username', 'user']],
  ['phone', ['手机号码', '手机号', '手机', '电话', 'phone', 'mobile', 'tel']],
  ['host', ['代理地址', '代理', 'proxy', 'ip地址', 'ip', 'host', '服务器地址', '服务器', '主机', '地址']],
  ['region', ['地区', '国家', 'region', 'country']],
  ['expires', ['过期时间', '到期时间', '到期', '有效期至', 'expires', 'expiry', 'expire']],
  ['url', ['网址', '链接', 'url', 'website', 'site']],
]

const ALIAS_TO_ROLE = new Map<string, FieldRole>()
for (const [role, aliases] of LABELS) for (const a of aliases) ALIAS_TO_ROLE.set(a, role)

const ALIASES = [...ALIAS_TO_ROLE.keys()].sort((a, b) => b.length - a.length)
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// ASCII labels must stand alone: "user" must not match "user1", the "user" of "1.2.3.4:8080:user:pass" or the
// "secret" of "otpauth://…?secret=…". CJK labels are usually glued to their neighbours ("密码123").
const aliasPattern = (a: string) =>
  /^[\x20-\x7e]+$/.test(a) ? `(?<![A-Za-z0-9:/@_?&-])${escapeRe(a)}(?![A-Za-z0-9])` : escapeRe(a)
const LABEL_RE = new RegExp(String.raw`(${ALIASES.map(aliasPattern).join('|')})\s*[:：=]?\s*([^\s,，;；、。|]+)?`, 'gi')

/** Values a role must not look like (filters "修改密码" style false positives). */
function acceptable(role: FieldRole, value: string): boolean {
  if (CJK.test(value) && role !== 'region' && role !== 'expires') return false
  if (role === 'recovery') return EMAIL.test(value)
  // "地址" is also a postal address; only a host-shaped value is a proxy or server address.
  if (role === 'host') return /[.:]/.test(value) && !/\s/.test(value)
  if (role === 'totp') return looksLikeTotp(value) || /^[A-Za-z2-7]{16,}$/.test(value)
  return true
}

/** One "label value" in running text. */
interface LabelHit {
  alias: string
  role: FieldRole
  value: string
  start: number
  end: number
}

/**
 * The value of a label is on the label's line, or on the next line when the label stands alone ("账号\na@b.com").
 * "以下是账号：\na@b.com----pw" is a title above a list, not an account.
 */
function valueOnLine(text: string, m: RegExpExecArray): boolean {
  if (!m[0].slice(m[1]!.length).includes('\n')) return true
  return !text.slice(text.lastIndexOf('\n', m.index - 1) + 1, m.index).trim()
}

/** Every "label value" in the text whose value fits its label. */
function labelHits(text: string): LabelHit[] {
  const hits: LabelHit[] = []
  for (const m of text.matchAll(LABEL_RE)) {
    const alias = m[1]!.toLowerCase()
    const value = m[2]
    const role = ALIAS_TO_ROLE.get(alias)
    if (!role || !value || ALIAS_TO_ROLE.has(value.toLowerCase()) || !acceptable(role, value)) continue
    if (!valueOnLine(text, m)) continue
    // "一个地区IP使用约7天": a label glued to running text is just a word.
    const gap = m[0].slice(m[1]!.length, m[0].length - value.length)
    if (CJK.test(value) && !/[\s:：=]/.test(gap)) continue
    let end = m.index + m[0].length
    let full = value
    // "到期 2026-12-12 20:29:04": the time after the date belongs to it.
    const time = role === 'expires' && DATE.test(value) ? text.slice(end).match(TIME_AFTER) : null
    if (time) {
      full = `${value} ${time[1]}`
      end += time[0].length
    }
    hits.push({ alias, role, value: full, start: m.index, end })
  }
  return hits
}

/** The first value of each role; the text around them is notes. */
function entryFromHits(text: string, hits: LabelHit[]): ParsedEntry | null {
  const used = hits.filter((h, i) => hits.findIndex((x) => x.role === h.role) === i)
  if (used.length === 0) return null
  let rest = ''
  let cursor = 0
  for (const h of used) {
    rest += `${text.slice(cursor, h.start)} `
    cursor = h.end
  }
  rest += text.slice(cursor)
  return { values: used.map((h) => ({ role: h.role, value: h.value })), rest: tidy(rest) }
}

/** Roles that say what a record is about. */
const IDENTITY = new Set<FieldRole>(['account', 'host', 'username'])

/**
 * "账号 a 密码 b\n账号 c 密码 d": a record per repeated account (or host) label. Null when it is one record, which
 * includes "代理 1.2.3.4:8080 … 地址 5.6.7.8:1080" (two labels) and a repeat that would leave a record of one value.
 */
function labelledRecords(text: string, hits: LabelHit[]): ParsedEntry[] | null {
  const anchor = hits.find((h) => IDENTITY.has(h.role))?.alias
  const starts = hits.filter((h) => h.alias === anchor).map((h) => h.start)
  if (starts.length < 2) return null
  const bounds = [0, ...starts.slice(1), text.length]
  const entries: ParsedEntry[] = []
  for (let i = 0; i + 1 < bounds.length; i++) {
    const from = bounds[i]!
    const to = bounds[i + 1]!
    const own = hits
      .filter((h) => h.start >= from && h.start < to)
      .map((h) => ({ ...h, start: h.start - from, end: h.end - from }))
    const entry = entryFromHits(text.slice(from, to), own)
    if (!entry || entry.values.length < 2) return null
    entries.push(entry)
  }
  return entries
}

function parseLabelledText(input: string): PasteResult {
  const text = input
    .split('\n')
    .map((l) => l.trim().replace(LIST_MARKER, ''))
    .join('\n')
  const hits = labelHits(text)
  const records = labelledRecords(text, hits)
  if (records) return { mode: 'bulk', entries: records }
  return { mode: 'single', entries: [entryFromHits(text, hits) ?? { values: [], rest: text }] }
}

function tidy(s: string) {
  return s
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^[\s,，;；、。|-]+|[\s,，;；、|-]+$/g, '')
}

// --- key-value text ----------------------------------------------------------

/** Label spelling for lookups: "recoveryEmail", "recovery_email" and "Recovery  email" are the same key. */
const norm = (s: string) =>
  s
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/_+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()

interface LabelMeaning {
  role?: FieldRole
  type: FieldType
}

/**
 * Every label a card can carry, in every language AicialNote writes, plus the paste aliases. A copied card
 * ("地址: 1.2.3.4:9004", "API Key: sk-…") therefore comes back with the same roles and types.
 */
const KNOWN_LABELS = new Map<string, LabelMeaning[]>()
/** Template id → the spellings of its field labels, for guessing which template a copied card came from. */
const TEMPLATE_LABELS = new Map<string, Set<string>>()

function indexLabels() {
  const tags = [...LOCALES, ...Object.keys(DRIVE_TRANSLATIONS)]
  const spellings = (l: Localized) => new Set(tags.map((t) => norm(pick(l, t))))
  const learn = (label: string, meaning: LabelMeaning) => {
    const list = KNOWN_LABELS.get(label) ?? []
    if (!list.some((m) => m.role === meaning.role && m.type === meaning.type)) list.push(meaning)
    KNOWN_LABELS.set(label, list)
  }
  for (const t of TEMPLATES) {
    const own = new Set<string>()
    for (const f of t.fields) {
      for (const s of spellings(f.label)) {
        own.add(s)
        learn(s, { role: f.role, type: f.type })
      }
    }
    TEMPLATE_LABELS.set(t.id, own)
  }
  for (const [role, d] of Object.entries(ROLE_DEFAULTS) as Array<[FieldRole, (typeof ROLE_DEFAULTS)[FieldRole]]>) {
    for (const s of spellings(d.label)) learn(s, { role, type: d.type })
  }
  for (const [alias, role] of ALIAS_TO_ROLE) learn(alias, { role, type: ROLE_DEFAULTS[role].type })
  // The secret fields paste makes, so a copied card reads them back as secrets, however long they are.
  for (const l of Object.values(SECRET_FIELD_LABELS)) for (const s of spellings(l)) learn(s, { type: 'password' })
}
indexLabels()

/**
 * Whether a value fits a role when its label is explicit. Looser than `acceptable`: "用户名: 张三" is meant,
 * but "地址: 北京市…" is a postal address, not a proxy.
 */
function fitsRole(role: FieldRole, value: string): boolean {
  if (role === 'host') return !CJK.test(value) && !/\s/.test(value)
  if (role === 'recovery') return EMAIL.test(value)
  if (role === 'totp') return looksLikeTotp(value) || /^[A-Za-z2-7\s]{16,}$/.test(value)
  return true
}

function meaningFor(label: string, value: string, taken: Set<FieldRole>): LabelMeaning {
  const known = KNOWN_LABELS.get(norm(label)) ?? []
  const fits = known.filter((m) => !m.role || fitsRole(m.role, value))
  const meaning = fits.find((m) => m.role && !taken.has(m.role)) ?? fits.find((m) => !m.role)
  // A second value for a role already filled, or one that doesn't fit: keep it as a field under its label.
  return meaning ?? { type: fits[0]?.type ?? shapeType(value, label) }
}

// "oauth_token", "Refresh Token", "client_secret" name a secret; "token_type" does not.
const SECRET_LABEL = /(?:^|\s)token$|secret/

/** The type of a value whose label has no meaning of its own. */
function shapeType(value: string, label: string): FieldType {
  if (tokenLabel(value) || SECRET_LABEL.test(norm(label))) return 'password'
  if (EMAIL.test(value)) return 'email'
  if (URL_RE.test(value)) return 'url'
  if (DATE_TIME.test(value)) return 'date'
  return 'text'
}

/** One "key → value" found in a line. */
interface Pair {
  label: string
  value: string
  /** Lookup key for the label's meaning; the last segment of a JSON path ("proxy.host" → "host"). */
  key: string
  known: boolean
  /** Only whitespace between key and value ("c c1"). */
  spaced: boolean
  /** The separator clearly marks a key ("Key: v", "key=v", "键：v", "【键】v"), unlike a bare "user:pass". */
  strong: boolean
}

// The first separator in a line ends the key. " - " and " | " need spaces around them, so "e-mail" stays one word.
// The colon of "https://" belongs to a link: "教程 https://…" is not the key "教程 https".
const SEPARATOR = /(\s*)(：|＝|=>|->|→|=|\t|\s\|\s|\s[-–—]\s|:(?!\/\/))(\s*)/
const STRONG_SEPARATORS = new Set(['：', '＝', '=>', '->', '→', '='])
const BRACKETED = /^[【[]([^】\]]{1,24})[】\]]\s*[:：]?\s*(.+)$/
const SECTION = /^(?:\[[^\]]+\]|【[^】]+】)$/
// Two labelled values on one line ("账号: a@b.com 密码: x") are labelled text, not one pair.
const INLINE_LABEL_RE = new RegExp(String.raw`(?:^|\s)(?:${ALIASES.map(escapeRe).join('|')})\s*[:：]`, 'i')
/** "1. ", "2、", "(3)", "- ", "• " in front of a line. "1.2.3.4" is not one: the marker needs a space after it. */
const LIST_MARKER = /^(?:[-*+•·]\s+|\d{1,4}[.)]\s+|\d{1,4}、\s*|[(（]\d{1,4}[)）]\s*|[①-⑳]\s*)/

/** List bullets, Markdown bold and shell `export` around a key. */
function cleanLine(line: string) {
  return line
    .replace(LIST_MARKER, '')
    .replace(/^export\s+(?=\w+=)/, '')
    .replace(/^\*\*([^*]+)\*\*/, '$1')
    .trim()
}

/** `"value",` → `value` (JSON-ish and .env lines). */
function unquote(s: string) {
  const t = s.trim().replace(/,$/, '').trim()
  const m = t.match(/^(["'`])(.*)\1$/)
  return m ? m[2]! : t
}

function makePair(rawLabel: string, rawValue: string, spaced: boolean, strongSeparator: boolean): Pair | null {
  const label = unquote(rawLabel.replace(/\*\*/g, ''))
  const value = unquote(rawValue)
  const words = label.split(' ')
  if (!label || label.length > 32 || words.length > 4) return null
  if (!/^[\p{L}\p{N}]/u.test(label) || !/\p{L}/u.test(label) || /[@/\\]/.test(label)) return null
  // A key is a name, not a value: "1.2.3.4", "a@b.com" or "代理 1.2.3.4" are not keys.
  if (classify(label) !== 'plain') return null
  const known = KNOWN_LABELS.has(norm(label))
  if (!known && words.length > 1 && /\d/.test(label)) return null
  if (value && INLINE_LABEL_RE.test(value)) return null
  if (spaced) {
    const tokens = value.split(/\s+/)
    if (tokens.length > (known ? 6 : 3) || tokens.some((t) => ALIAS_TO_ROLE.has(t.toLowerCase()))) return null
  }
  if (!known && (label.length > (spaced ? 16 : 24) || value.length > 120 || /[，。！？]/.test(value))) return null
  const strong = !spaced && (strongSeparator || CJK.test(label) || words.length > 1)
  return { label, value, key: label, known, spaced, strong: strong || known }
}

/** "key: value", "key=value", "key value" … → the pair, or null when the line is something else. */
function splitPair(raw: string): Pair | null {
  const line = cleanLine(raw)
  // A URL, a proxy or a host:port is a value on its own. ("a@b.com:pw" is rejected by its key.)
  const kind = classify(line)
  if (kind === 'url' || kind === 'proxy' || kind === 'host' || kind === 'date' || kind === 'totp') return null
  const bracket = line.match(BRACKETED)
  if (bracket) {
    const p = makePair(bracket[1]!, bracket[2]!, false, true)
    if (p) return p
  }
  const m = line.match(SEPARATOR)
  if (m && m.index! > 0) {
    const sep = m[2]!.trim() || 'tab'
    // A bare "user:pass" is weak evidence; "Key: value" with a space is a label.
    const strong = STRONG_SEPARATORS.has(sep) || (sep === ':' && m[3]!.length > 0)
    const p = makePair(line.slice(0, m.index), line.slice(m.index! + m[0].length), false, strong)
    if (p) return p
  }
  // Whitespace only. A known label may have several words ("Recovery email a@b.com").
  const words = line.split(/\s+/)
  for (let n = Math.min(4, words.length - 1); n >= 1; n--) {
    const label = words.slice(0, n).join(' ')
    if (n > 1 && !KNOWN_LABELS.has(norm(label))) continue
    const p = makePair(label, words.slice(n).join(' '), true, false)
    if (p) return p
  }
  return null
}

/** "a=1; b=2", "a:1 b:2": several pairs on one line → one line per pair. */
function expandLine(line: string): string[] {
  for (const d of [/\s*[;；&]\s*/, /\s*[,，]\s*/, /\s+/]) {
    const parts = line.split(d).filter(Boolean)
    if (parts.length >= 2 && parts.every((p) => splitPair(p)?.value && !splitPair(p)!.spaced)) return parts
  }
  return [line]
}

/** Values for a list of pairs, in order. Repeated roles stay fields under their own label. */
function pairsToValues(pairs: Pair[]): ParsedValue[] {
  const taken = new Set<FieldRole>()
  return pairs.map((p) => {
    const meaning = p.known ? meaningFor(p.key, p.value, taken) : { type: shapeType(p.value, p.key) }
    const v: ParsedValue = { value: p.value, label: p.label, type: meaning.type }
    if (meaning.role) {
      v.role = meaning.role
      taken.add(meaning.role)
    }
    return v
  })
}

/** Whether a pair's label names what its record is about ("账号", "IP", "用户名"). */
function isIdentity(p: Pair): boolean {
  if (!p.known) return false
  return (KNOWN_LABELS.get(norm(p.key)) ?? []).some((m) => m.role && IDENTITY.has(m.role) && fitsRole(m.role, p.value))
}

/**
 * A pair starts the next record when its label already appeared in this one as the first label or as an
 * account / host label. Only the same label counts: "账号: alice … 邮箱: a@gmail.com" is one website login.
 */
function startsRecord(pairs: Pair[], p: Pair): boolean {
  const label = norm(p.label)
  return pairs.some((q, i) => norm(q.label) === label && (i === 0 || isIdentity(q)))
}

/**
 * Text made of key-value lines, which is what "copy card" writes and what most notes look like. Unknown keys
 * become fields of their own. Lines that are not pairs go to notes, or continue a multi-line value. A label that
 * comes back starts the next record, so "账号：…\n密码：…\n\n账号：…" is several entries.
 *
 * "alice:secret1" lines alone are login pairs (bulk), not keys, so this needs evidence first: a known label, a
 * clear separator ("Key: v", "k=v", "键：v"), or forms mixed within one paragraph ("a:a1" next to "c c1").
 */
function parseKeyValues(text: string): ParsedEntry[] | null {
  const lines: Array<{ line: string; para: number; pair: Pair | null; inline: boolean }> = []
  let sections = false
  text.split(/\n[ \t]*\n/).forEach((paragraph, para) => {
    for (const raw of paragraph.split('\n')) {
      const trimmed = raw.trim()
      if (!trimmed) continue
      if (SECTION.test(trimmed)) {
        sections = true
        continue
      }
      const parts = expandLine(trimmed)
      for (const line of parts) lines.push({ line, para, pair: splitPair(line), inline: parts.length > 1 })
    }
  })

  const paras = new Map<number, { explicit: boolean; spaced: boolean; strong: boolean }>()
  for (const l of lines) {
    if (!l.pair) continue
    const p = paras.get(l.para) ?? { explicit: false, spaced: false, strong: false }
    if (l.pair.spaced) p.spaced = true
    else p.explicit = true
    if (l.pair.strong || l.inline) p.strong = true
    paras.set(l.para, p)
  }
  const evidence = [...paras.values()].some((p) => p.strong || (p.explicit && p.spaced))
  if (!evidence) return null
  // "c c1" only counts next to explicit pairs; elsewhere "首次登录 请改密码" is just a sentence.
  for (const l of lines) {
    if (l.pair?.spaced && !l.pair.known && !paras.get(l.para)?.explicit) l.pair = null
  }
  const count = lines.filter((l) => l.pair).length
  if (count * 2 < lines.length && count < 3) return null

  const group = (split: boolean): ParsedEntry[] => {
    const records: Array<{ pairs: Pair[]; rest: string[] }> = [{ pairs: [], rest: [] }]
    let last: Pair | undefined
    let lastPara = -1
    for (const l of lines) {
      const record = records.at(-1)!
      // A key without a value ("您的账号信息如下：") is a line of notes.
      if (l.pair?.value) {
        // A copy, because a multi-line value grows below and this runs twice.
        last = { ...l.pair }
        lastPara = l.para
        if (split && startsRecord(record.pairs, last)) records.push({ pairs: [last], rest: [] })
        else record.pairs.push(last)
        continue
      }
      // "copy card" writes a multi-line value as is, so its later lines carry no key. A blank line ends it: the
      // card's notes come after one.
      const multiline = last && l.para === lastPara && meaningFor(last.key, last.value, new Set()).type === 'multiline'
      if (last && multiline) last.value += `\n${l.line}`
      else {
        record.rest.push(l.line)
        last = undefined
      }
    }
    return records.map((r) => ({ values: pairsToValues(r.pairs), rest: tidy(r.rest.join('\n')) }))
  }
  // "Copy all" marks each card with "[Title]"; that is one item, whatever repeats in it. A record of one value is
  // more likely a second value of the record before it.
  const records = sections ? [] : group(true)
  if (records.length > 1 && records.every((r) => r.values.length >= 2)) return records
  return group(false)
}

// --- JSON --------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function jsonPairs(o: Record<string, unknown>, prefix = ''): Pair[] {
  const out: Pair[] = []
  for (const [k, v] of Object.entries(o)) {
    const label = `${prefix}${k}`
    if (isRecord(v)) out.push(...jsonPairs(v, `${label}.`))
    else if (v === null || v === undefined || v === '') continue
    else {
      const value = Array.isArray(v)
        ? v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ')
        : String(v)
      out.push({ label, value, key: k, known: KNOWN_LABELS.has(norm(k)), spaced: false, strong: true })
    }
  }
  return out
}

/** A JSON object is one entry; an array of objects is one entry per object. */
function parseJson(text: string): PasteResult | null {
  if (!/^[[{]/.test(text)) return null
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  const entry = (o: Record<string, unknown>): ParsedEntry => ({ values: pairsToValues(jsonPairs(o)), rest: '' })
  if (isRecord(data)) return { mode: 'single', entries: [entry(data)] }
  if (Array.isArray(data) && data.length > 0 && data.every(isRecord)) {
    return { mode: data.length > 1 ? 'bulk' : 'single', entries: data.map(entry) }
  }
  return null
}

function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const data: unknown = JSON.parse(text)
    return isRecord(data) ? data : null
  } catch {
    return null
  }
}

// How many lines one object among other lines may span. Bounds the work on text full of braces.
const MAX_OBJECT_LINES = 200

/** A JSON object that starts on line `i`, written on one line or several, and the line after it. */
function objectAt(lines: string[], i: number): { object: Record<string, unknown>; next: number } | null {
  if (!lines[i]!.trimStart().startsWith('{')) return null
  for (let j = i; j < Math.min(lines.length, i + MAX_OBJECT_LINES); j++) {
    if (!lines[j]!.trimEnd().endsWith('}')) continue
    const object = jsonObject(lines.slice(i, j + 1).join('\n'))
    if (object) return { object, next: j + 1 }
  }
  return null
}

/** Adds an object's values to a record. A role the record already has stays a field under the object's label. */
function addValues(entry: ParsedEntry, values: ParsedValue[]) {
  for (const v of values) {
    const same = entry.values.filter((x) => v.role && x.role === v.role)
    if (same.some((x) => x.value === v.value)) continue
    entry.values.push(same.length ? { value: v.value, label: v.label, type: v.type } : v)
  }
}

/**
 * JSON objects among other lines, such as the token file a seller puts under a login:
 * "user----pw----KEY\n{"oauth_token": "…"}". An object's keys are added to the record on the lines just above
 * it. An object with no text above it (at the top, or under another object) is a record of its own, so one object
 * per line is one record each. Null when there is no object.
 */
function parseWithObjects(text: string): PasteResult | null {
  const lines = text.split('\n')
  const parts: Array<string[] | Record<string, unknown>> = []
  for (let i = 0; i < lines.length; ) {
    const found = objectAt(lines, i)
    const last = parts.at(-1)
    if (found) parts.push(found.object)
    else if (Array.isArray(last)) last.push(lines[i]!)
    else parts.push([lines[i]!])
    i = found ? found.next : i + 1
  }
  if (parts.every(Array.isArray)) return null
  const entries: ParsedEntry[] = []
  let above: ParsedEntry | undefined
  for (const part of parts) {
    if (Array.isArray(part)) {
      const own = part.join('\n').trim()
      const parsed = own ? parseText(own).entries : []
      entries.push(...parsed)
      above = parsed.at(-1)
      continue
    }
    const values = pairsToValues(jsonPairs(part))
    if (above) addValues(above, values)
    else entries.push({ values, rest: '' })
    above = undefined
  }
  return { mode: entries.length > 1 ? 'bulk' : 'single', entries }
}

// --- delimited lines ---------------------------------------------------------

/** Cuts a line into cells. Empty cells stay, so a table row keeps its columns. */
interface Splitter {
  split: (line: string) => string[]
}

const byPattern = (re: RegExp): Splitter => ({ split: (line) => line.split(re).map((c) => c.trim()) })

/** CSV-style cells: in `"p,w",x` the first comma is part of the value. */
function quotedCells(line: string, separators: string): string[] {
  const cells: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (quoted) {
      if (ch !== '"') cell += ch
      else if (line[i + 1] === '"') {
        cell += '"'
        i++
      } else quoted = false
    } else if (ch === '"' && !cell.trim()) {
      quoted = true
      cell = ''
    } else if (separators.includes(ch)) {
      cells.push(cell.trim())
      cell = ''
    } else cell += ch
  }
  cells.push(cell.trim())
  return cells
}

const quotedOr = (separators: string, re: RegExp): Splitter => ({
  split: (line) => (line.includes('"') ? quotedCells(line, separators) : byPattern(re).split(line)),
})

// Split on colons, but "1.2.3.4:8080" stays one value: "a@b.com:pw:1.2.3.4:8080" is three.
const COLONS: Splitter = {
  split: (line) => {
    const parts = line.split(/[:：]/)
    const cells: string[] = []
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!.trim()
      const next = parts[i + 1]?.trim() ?? ''
      if (PORT.test(next) && (IPV4_ONLY.test(part) || DOMAIN_ONLY.test(part))) {
        cells.push(`${part}:${next}`)
        i++
      } else cells.push(part)
    }
    return cells
  },
}

// "a@b.com/pw/r@c.com", "a@b.com-pw": an address can't go on past its TLD, so the next character is a delimiter.
const EMAIL_GLUED = /^([^\s@]+@[^\s@]+?\.\p{L}{2,})([/\\#-])(?=\S)(.*)$/u

// A dash splits once, since passwords often have dashes; a slash splits the rest too.
const AFTER_EMAIL: Splitter = {
  split: (line) => {
    const m = line.match(EMAIL_GLUED)
    if (!m || !EMAIL.test(m[1]!)) return [line]
    return [m[1]!, ...(m[2] === '/' || m[2] === '\\' ? m[3]!.split(m[2]) : [m[3]!])].map((c) => c.trim())
  },
}

/** What a line can be as a whole, spaces and colons included ("JBSW Y3DP …", "2026-12-12 20:29:04"). */
const WHOLE = new Set<Kind>(['email', 'url', 'proxy', 'host', 'date', 'totp'])

// Words and nothing else: "United States", an app password in groups.
const WORDS = /^\p{L}[\p{L}\s.'’&-]*$/u

/**
 * Whether colons may cut the line ("a@b.com:pw:1.2.3.4:8080"). Not "Key: value", a URL or a sentence: spaces may
 * only sit inside a 2FA key written in groups or between words ("a@b.com:pw:abcd efgh …:1//0…:United States"),
 * so "1.2.3.4:8080 user1 secret 2026-12-01 10:00" is still cut at its spaces.
 */
function colonDelimited(line: string): boolean {
  if (!/[:：]/.test(line) || line.includes('://') || /\s[:：]|[:：]\s/.test(line)) return false
  return line.split(/[:：]/).every((cell) => !/\s/.test(cell) || looksLikeTotp(cell) || WORDS.test(cell))
}

/** The delimiters a line may use, strongest first. */
function splitters(line: string): Splitter[] {
  const out: Splitter[] = []
  const colons = colonDelimited(line)
  if (line.includes('\t')) out.push(quotedOr('\t', /[ \t]*\t[ \t]*/))
  // The longest run of dashes is the delimiter, so "pass--1" survives in "a@b.com----pass--1".
  const dashes = line.match(/-{2,}/g)
  if (dashes) {
    const run = Math.max(...dashes.map((d) => d.length))
    const dash = byPattern(new RegExp(String.raw`\s*-{${run},}\s*`))
    // Tokens and passwords may hold "--": a short run that cuts fewer values than the colons is part of one.
    if (run >= 4 || !colons || dash.split(line).length >= COLONS.split(line).length) out.push(dash)
  }
  if (/[—–]{2,}/.test(line)) out.push(byPattern(/\s*[—–]{2,}\s*/))
  if (/[|｜丨]/.test(line)) out.push(byPattern(/\s*[|｜丨]\s*/))
  if (/[;；]/.test(line)) out.push(quotedOr(';；', /\s*[;；]\s*/))
  if (/[,，]/.test(line)) out.push(quotedOr(',，', /\s*[,，]\s*/))
  if (/\s\/\s/.test(line)) out.push(byPattern(/\s+\/\s+/))
  const kind = classify(line)
  if (WHOLE.has(kind) || (kind === 'phone' && line.startsWith('+'))) return out
  if (EMAIL_GLUED.test(line)) out.push(AFTER_EMAIL)
  if (colons) out.push(COLONS)
  if (/\s/.test(line)) out.push(byPattern(/\s+/))
  return out
}

/** The delimiter of a line: the strongest one that cuts it into two values or more. */
function splitterFor(line: string): Splitter | null {
  return splitters(line).find((s) => s.split(line).filter(Boolean).length >= 2) ?? null
}

const KEY_GROUP = /^(?:[A-Z2-7]{4}|[a-z2-7]{4})$/

/**
 * Puts back values a delimiter cut apart: a port in a column of its own ("1.2.3.4 8080"), a date and its time,
 * a 2FA key written in groups ("JBSW Y3DP EHPK 3PXP") and a phone number with spaces ("+1 415 555 0100").
 */
function rejoin(tokens: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    const next = tokens[i + 1] ?? ''
    // A domain followed by a number is only an address in a "host port user pass" row; "bob.smith 1234" is a login.
    if (
      PORT.test(next) &&
      Number(next) <= 65535 &&
      (IPV4_ONLY.test(t) || (DOMAIN_ONLY.test(t) && tokens.length - i >= 4))
    ) {
      out.push(`${t}:${next}`)
      i++
      continue
    }
    if (DATE.test(t) && TIME.test(next)) {
      out.push(`${t} ${next}`)
      i++
      continue
    }
    let n = 0
    while (KEY_GROUP.test(tokens[i + n] ?? '')) n++
    if (n >= 4 && /^[A-Za-z2-7]{1,3}$/.test(tokens[i + n] ?? '')) n++
    if (n >= 4 && looksLikeTotp(tokens.slice(i, i + n).join(''))) {
      out.push(tokens.slice(i, i + n).join(''))
      i += n - 1
      continue
    }
    if (/^\+\d{1,4}$/.test(t)) {
      let phone = t
      let j = i + 1
      while (/^[\d()-]{2,}$/.test(tokens[j] ?? '') && `${phone}${tokens[j]}`.replace(/\D/g, '').length <= 15) {
        phone += ` ${tokens[j]}`
        j++
      }
      if (j > i + 1 && isPhone(phone)) {
        out.push(phone)
        i = j - 1
        continue
      }
    }
    out.push(t)
  }
  return out
}

function tokensOf(line: string): string[] {
  return rejoin(splitterFor(line)?.split(line).filter(Boolean) ?? [line])
}

// --- tables ------------------------------------------------------------------

// "格式：账号----密码----辅助邮箱", "账号格式: …", "Format: …" in front of a header row.
const HEADER_PREFIX = /^[^\s:：]{0,8}(?:格式|format)\s*[:：]\s*/i
// The "| --- | :---: |" line under a Markdown header.
const TABLE_RULE = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/
// A column of row numbers.
const ROW_NUMBER_LABEL = /^(?:#|no\.?|序号|编号)$/i

/** "| a | b |" → "a | b". */
const unpipe = (line: string) => (line.length > 1 && /^\|.*\|$/.test(line) ? line.slice(1, -1).trim() : line)

function isHeaderCell(cell: string): boolean {
  if (ROW_NUMBER_LABEL.test(cell)) return true
  return (
    cell.length <= 24 &&
    cell.split(/\s+/).length <= 3 &&
    /\p{L}/u.test(cell) &&
    !/[@/\\:：=]/.test(cell) &&
    classify(cell) === 'plain'
  )
}

/** A header row: every cell a name, and most of them names AicialNote knows ("邮箱", "password", "2FA"). */
function isHeader(cells: string[]): boolean {
  const named = cells.filter((c) => !ROW_NUMBER_LABEL.test(c))
  if (named.length < 2 || !cells.every((c) => c && isHeaderCell(c))) return false
  const known = named.filter((c) => KNOWN_LABELS.has(norm(c))).length
  return known >= Math.max(2, Math.ceil(named.length / 2))
}

/** A row under a header: each cell is the value of its column. */
function tableRow(labels: string[], cells: string[]): ParsedEntry {
  const pairs: Pair[] = []
  const rest: string[] = []
  cells.forEach((value, i) => {
    const label = labels[i]
    if (!value || (label && ROW_NUMBER_LABEL.test(label))) return
    if (!label) rest.push(value)
    else pairs.push({ label, value, key: label, known: KNOWN_LABELS.has(norm(label)), spaced: false, strong: true })
  })
  return { values: pairsToValues(pairs), rest: rest.join(' ') }
}

/**
 * Rows under a header row: CSV, TSV, a Markdown table, "邮箱----密码----2FA". The header decides what each column
 * is, so a numeric password or a username that looks like a host lands in the right field. The header may follow
 * a title line or two, which go to the first entry's notes.
 */
function parseTable(text: string): PasteResult | null {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !TABLE_RULE.test(l))
    .map(unpipe)
  for (let h = 0; h < Math.min(3, lines.length - 1); h++) {
    const head = lines[h]!.replace(HEADER_PREFIX, '')
    const splitter = splitterFor(head)
    const labels = splitter?.split(head)
    if (!splitter || !labels || !isHeader(labels)) continue
    const entries: ParsedEntry[] = []
    const notes = lines.slice(0, h)
    for (const raw of lines.slice(h + 1)) {
      const line = raw.replace(LIST_MARKER, '')
      let cells = splitter.split(line)
      if (cells.filter(Boolean).length < 2) cells = splitterFor(line)?.split(line) ?? []
      if (cells.filter(Boolean).length >= 2) entries.push(tableRow(labels, cells))
      else {
        const last = entries.at(-1)
        if (last) last.rest = tidy(`${last.rest}\n${line}`)
        else notes.push(line)
      }
    }
    if (entries.length === 0) return null
    if (notes.length) entries[0]!.rest = tidy([...notes, entries[0]!.rest].join('\n'))
    return { mode: entries.length > 1 ? 'bulk' : 'single', entries }
  }
  return null
}

// --- unlabelled lines --------------------------------------------------------

// "1 a@b.com …", "1----a@b.com----…", "1\ta@b.com\t…": a row number, but only when every line has the next one.
const ROW_NUMBER = /^(\d{1,5})(?:[ \t]+|[ \t]*(?:-{2,}|[|｜,，;；])[ \t]*)(?=\S)/

function dropRowNumbers(lines: string[]): string[] {
  const m = lines.map((l) => l.match(ROW_NUMBER))
  const counted = lines.length > 1 && m.every((x, i) => x && (i === 0 || Number(x[1]) === Number(m[i - 1]![1]) + 1))
  return counted ? lines.map((l, i) => l.slice(m[i]![0].length)) : lines
}

interface Line extends Row {
  /** Index of the paragraph (blank-line separated block) the line is in. */
  para: number
}

function rowsOf(text: string): Line[] {
  const lines: Array<{ line: string; para: number }> = []
  text.split(/\n[ \t]*\n/).forEach((paragraph, para) => {
    for (const raw of paragraph.split('\n')) {
      const line = raw.trim().replace(LIST_MARKER, '').trim()
      if (line) lines.push({ line, para })
    }
  })
  const numbered = dropRowNumbers(lines.map((l) => l.line))
  return lines.map((l, i) => ({ line: numbered[i]!, para: l.para, tokens: tokensOf(numbered[i]!) }))
}

/** A line that stands on its own as a record: several values, or a proxy with its login. */
const isRecordRow = (r: Row) => r.tokens.length >= 2 || (r.tokens.length === 1 && classify(r.tokens[0]!) === 'proxy')
const isHostRow = (r: Row) => r.tokens.length === 1 && classify(r.tokens[0]!) === 'host'
const isEmailRow = (r: Row) => r.tokens.length === 1 && classify(r.tokens[0]!) === 'email'

/** What a record starting with this line is about: an e-mail account or an address. */
function anchorOf(r: Row): 'email' | 'host' | null {
  const kind = classify(r.tokens[0]!)
  if (kind === 'email') return 'email'
  if (kind === 'host' || kind === 'proxy') return 'host'
  return null
}

/**
 * Records written over several lines: blocks separated by blank lines ("a@b.com\npw\n\nc@d.com\npw"), or lines that
 * each start a record of the same kind ("a@b.com----pw\nKEY\nc@d.com----pw\nKEY"). A lone e-mail line doesn't start
 * one, since it may be the recovery address. Null when the text is one record.
 */
function recordBlocks(rows: Line[]): ParsedEntry[] | null {
  const groups: Line[][] = []
  for (const r of rows) {
    const group = groups.at(-1)
    const anchor = group ? anchorOf(group[0]!) : null
    const own = anchorOf(r)
    const starts =
      !group ||
      r.para !== group.at(-1)!.para ||
      (own !== null && (anchor === null || own === anchor) && (isRecordRow(r) || own === 'host'))
    if (starts) groups.push([r])
    else group.push(r)
  }
  // A block that doesn't start with an e-mail or an address belongs to the record before it; at the top it is a title.
  const records: Line[][] = []
  const preamble: string[] = []
  for (const g of groups) {
    if (anchorOf(g[0]!)) records.push(g)
    else if (records.length) records.at(-1)!.push(...g)
    else preamble.push(...g.map((r) => r.line))
  }
  if (records.length < 2 || new Set(records.map((g) => anchorOf(g[0]!))).size > 1) return null
  const entries = records.map(assignByShape)
  if (entries.some((e) => e.values.length < 2 && !e.values.some((v) => v.role === 'host'))) return null
  if (preamble.length) entries[0]!.rest = tidy([...preamble, entries[0]!.rest].join('\n'))
  return entries
}

function parseUnlabelled(text: string): PasteResult {
  const rows = rowsOf(text)
  const bulk = (entries: ParsedEntry[]): PasteResult => ({ mode: 'bulk', entries })
  const each = () => bulk(rows.map((r) => assignByShape([r])))
  if (rows.length > 1 && (rows.every(isRecordRow) || rows.every(isHostRow))) return each()
  // Three e-mails or more, one per line, are accounts; two may be an account and its recovery address.
  if (rows.length > 2 && rows.every(isEmailRow)) return each()
  const blocks = recordBlocks(rows)
  if (blocks) return bulk(blocks)
  return { mode: 'single', entries: [assignByShape(rows)] }
}

// --- entry point -------------------------------------------------------------

function hasLabels(text: string): boolean {
  for (const m of text.matchAll(LABEL_RE)) {
    if (!m[2] || !valueOnLine(text, m)) continue
    // English words are only labels when followed by a separator ("Email: …").
    if (CJK.test(m[1]!) || /^\s*[:：=]/.test(m[0].slice(m[1]!.length))) return true
  }
  return false
}

export function parsePaste(input: string): PasteResult {
  const original = input.replace(/\r\n?/g, '\n').trim()
  if (!original) return { mode: 'single', entries: [] }
  return parseJson(original) ?? parseWithObjects(original) ?? parseText(original)
}

/** Text without JSON in it. */
function parseText(original: string): PasteResult {
  const table = parseTable(original)
  if (table) return table

  // "Copy all" on an item writes its name, a blank line, then "[Card title]" and the fields.
  const head = original.match(/^([^\n[]+)\n[ \t]*\n(?=\[[^\]\n]+\]\n)/)
  const name = head?.[1]?.trim()
  const records = parseKeyValues(head ? original.slice(head[0].length) : original)
  if (records && records.length > 1) return { mode: 'bulk', entries: records }
  if (records) return { mode: 'single', entries: [name ? { ...records[0]!, name } : records[0]!] }

  return hasLabels(original) ? parseLabelledText(original) : parseUnlabelled(original)
}

// --- mapping onto a card -----------------------------------------------------

const EMAIL_DOMAINS: Array<[RegExp, string]> = [
  [/@(gmail|googlemail)\.com$/i, 'google'],
  [/@(outlook|hotmail|live|msn)\.[a-z.]+$/i, 'microsoft'],
  [/@(icloud|me|mac)\.com$/i, 'apple'],
]

/**
 * The template that best fits the entry. A copied card names its fields, so the template whose labels match
 * the most wins ("网络名称 + 密码" is Wi-Fi). Otherwise, or on a tie, the values decide.
 */
export function guessTemplate(entry: ParsedEntry): string {
  const byShape = guessByShape(entry)
  if (entry.values.filter((v) => v.label).length < 2) return byShape
  // How many values have a slot in the template: by label ("端口"), or by role (username ↔ account).
  const score = (id: string) => {
    const t = TEMPLATES.find((x) => x.id === id)
    if (!t) return 0
    const roles = new Set(t.fields.map((f) => f.role))
    const fits = (v: ParsedValue) =>
      (v.label && TEMPLATE_LABELS.get(id)?.has(norm(v.label))) ||
      (v.role &&
        (roles.has(v.role) ||
          (v.role === 'username' && roles.has('account')) ||
          (v.role === 'account' && roles.has('username')))) ||
      (id === 'proxy' && v === portOf(entry))
    return entry.values.filter(fits).length
  }
  let best = byShape
  let bestScore = score(byShape)
  for (const t of TEMPLATES) {
    if (t.id === CUSTOM_TEMPLATE_ID) continue
    const s = score(t.id)
    if (s > bestScore) {
      best = t.id
      bestScore = s
    }
  }
  return bestScore >= 2 ? best : byShape
}

function guessByShape(entry: ParsedEntry): string {
  const get = (role: FieldRole) => entry.values.find((v) => v.role === role)?.value
  const host = entry.values.find((v) => v.role === 'host')
  if (host) {
    // "主机 / 服务器 + 端口" is a server; "IP / 代理 + 端口" is how proxies are sold.
    const server = host.label && SERVER_LABELS.has(norm(host.label)) && portOf(entry)
    return server ? 'server' : 'proxy'
  }
  const account = get('account')
  if (account) {
    for (const [re, id] of EMAIL_DOMAINS) if (re.test(account)) return id
    if (get('url')) return 'website'
    if (EMAIL.test(account)) return 'email'
    return 'website'
  }
  if (get('url')) return 'website'
  return 'custom'
}

/** The name of a pasted ID: the name the text gave, else its whole e-mail address or account, else its address. */
export function guessName(entry: ParsedEntry): string {
  if (entry.name) return entry.name
  const found = entry.values.find((v) => v.role === 'account' || v.role === 'host')
  // A proxy address may carry its scheme ("socks5://1.2.3.4:1080"); the name doesn't need it.
  return (found?.value ?? '').replace(/^[a-z][\w+.-]*:\/\//i, '')
}

const PORT_LABELS = new Set(['port', '端口', '端口号'])
const SERVER_LABELS = new Set(['主机', '服务器', '服务器地址', 'host', 'server', 'hostname'])

/** The pasted "端口 / port" value, when there is one. */
function portOf(entry: ParsedEntry) {
  return entry.values.find((v) => !v.role && v.label && PORT_LABELS.has(norm(v.label)) && /^\d{1,5}$/.test(v.value))
}

/** A proxy card keeps the port in its address, so "IP: 1.2.3.4" + "端口: 8080" becomes "1.2.3.4:8080". */
function joinProxyPort(entry: ParsedEntry): ParsedValue[] {
  const port = portOf(entry)
  const host = entry.values.find((v) => v.role === 'host')
  if (!port || !host || /:\d+\/?$/.test(host.value)) return entry.values
  return entry.values.flatMap((v) =>
    v === port ? [] : v === host ? [{ ...v, value: `${v.value}:${port.value}` }] : [v],
  )
}

/**
 * Builds a card from a template and fills it with parsed values. Template slots the paste left empty are dropped,
 * so the card shows only what was pasted; when nothing was recognised the template is kept to be filled by hand.
 */
export function entryToCard(entry: ParsedEntry, templateId: string, locale: string): Card {
  const card = createCard(templateId, locale)
  if (templateId === 'custom') card.fields = []
  const values = templateId === 'proxy' ? joinProxyPort(entry) : entry.values
  for (const { role, value, label, type } of values) {
    // A pasted label names its slot ("端口", "API Key"), even when two slots share a role or a spelling.
    const slot =
      (label ? card.fields.find((f) => !f.value && norm(f.label) === norm(label)) : undefined) ??
      (role
        ? (card.fields.find((f) => f.role === role && !f.value) ??
          (role === 'username' ? card.fields.find((f) => f.role === 'account' && !f.value) : undefined) ??
          (role === 'account' ? card.fields.find((f) => f.role === 'username' && !f.value) : undefined))
        : undefined)
    if (slot) slot.value = value
    else {
      const d = role ? ROLE_DEFAULTS[role] : undefined
      card.fields.push(
        createField({
          label: label ? pastedLabel(label, locale) : d ? pick(d.label, locale) : '',
          type: type ?? d?.type ?? 'text',
          value,
          role,
        }),
      )
    }
  }
  if (card.fields.some((f) => f.value)) card.fields = card.fields.filter((f) => f.value)
  // What paste couldn't place stays with the card it came with.
  if (entry.rest.trim()) card.notes = textToDoc(entry.rest)
  return card
}
