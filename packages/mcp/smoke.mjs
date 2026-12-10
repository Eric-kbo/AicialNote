// End-to-end check of the built program, the way an assistant runs it: `dist/aicialnote-mcp.mjs` is started over
// stdio with real command-line flags, against a vault in a temporary folder, and driven by the SDK's own client.
// The unit tests call the handlers in-process; this covers the bundle, the CLI and the process around them.
//
//   pnpm build:mcp && pnpm --filter aicialnote-mcp smoke
//
// It never touches a real vault or the real ~/.aicialnote: everything lives in one temporary folder.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const here = dirname(fileURLToPath(import.meta.url))
const bin = join(here, 'dist/aicialnote-mcp.mjs')
if (!existsSync(bin)) throw new Error(`${bin} is missing. Run pnpm build:mcp first.`)

const root = mkdtempSync(join(tmpdir(), 'aicialnote-mcp-smoke-'))
const vault = join(root, 'vault')
const config = join(root, 'config')
const env = { ...process.env, AICIALNOTE_CONFIG_DIR: config }
for (const key of ['AICIALNOTE_FOLDER', 'AICIALNOTE_ACCESS', 'AICIALNOTE_READ_ONLY']) delete env[key]

const PASSWORD = 'Pw-One!x9'
const TOTP_SECRET = 'JBSWY3DPEHPK3PXP'
let failures = 0
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}`)
  if (!ok) failures++
}

/** Starts the program with these flags. `answer` makes the client show the confirmation dialog (elicitation). */
async function start(flags, answer) {
  const client = new Client(
    { name: 'smoke', version: '1' },
    { capabilities: answer ? { elicitation: { form: {} } } : {} },
  )
  const asked = []
  if (answer) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      asked.push(req.params.message)
      return answer === 'close' ? { action: 'cancel' } : { action: 'accept', content: { decision: answer } }
    })
  }
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, ...flags], env, stderr: 'pipe' })
  await client.connect(transport)
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args })
    const text = res.content?.[0]?.text ?? ''
    let json
    try {
      json = JSON.parse(text)
    } catch {}
    return { error: Boolean(res.isError), text, json }
  }
  return { client, call, asked, close: () => client.close() }
}

const files = (dir) => (existsSync(join(vault, dir)) ? readdirSync(join(vault, dir), { recursive: true }) : [])
const run = (...flags) => spawnSync(process.execPath, [bin, ...flags], { env, encoding: 'utf8', timeout: 30_000 })

try {
  // --- setup, as a user does it ------------------------------------------------------------------------------
  const init = run('--folder', vault, '--init', '--check')
  check(init.status === 0 && /Accounts: 0/.test(init.stdout), '--init --check creates an empty vault and reports it')
  check(/Manual review/.test(init.stdout), 'the default mode is manual review')
  check(run('--version').stdout.trim().length > 0, '--version prints the version')

  // --- full access: every tool ----------------------------------------------------------------------------------
  {
    const s = await start(['--folder', vault, '--access', 'full'])
    const info = s.client.getServerVersion()
    check(info?.title === 'AicialNote' && info?.icons?.length === 1, 'serverInfo carries title and icon')
    check(Boolean(s.client.getInstructions()), 'the server sends its instructions')
    const tools = (await s.client.listTools()).tools
    check(tools.length === 12, `12 tools offered (${tools.length})`)
    check(
      tools.every((t) => t.description && t.annotations),
      'every tool has a description and annotations',
    )

    const added = await s.call('add_accounts', {
      text: `linda@gmail.com----${PASSWORD}----rec@example.com----${TOTP_SECRET}\nbob@gmail.com----Bob-Pass2`,
      tags: ['smoke'],
    })
    check(!added.error && added.json?.created === 2, 'add_accounts saves two accounts from pasted lines')
    check(!added.text.includes(PASSWORD) && !added.text.includes(TOTP_SECRET), 'the save result masks secrets')

    const found = await s.call('search_accounts', { query: 'gmail' })
    check(found.json?.total === 2, 'search_accounts finds both')
    check(!found.text.includes(PASSWORD) && !found.text.includes('Bob-Pass2'), 'search never returns passwords')
    check((await s.call('search_accounts', { query: PASSWORD })).json?.total === 0, 'search never matches a password')

    const plain = await s.call('get_account', { id: 'ID-0001' })
    check(
      !plain.text.includes(PASSWORD) && plain.text.includes('"hidden":true'),
      'get_account hides secrets by default',
    )
    const full = await s.call('get_account', { id: 'ID-0001', include_secrets: true })
    check(full.text.includes(PASSWORD), 'get_account with include_secrets returns the password')
    check(!full.text.includes(TOTP_SECRET), 'get_account never returns the 2FA secret')
    const code = await s.call('get_totp_code', { id: '1' })
    check(/\b\d{6}\b/.test(code.text) && !code.text.includes(TOTP_SECRET), 'get_totp_code gives a 6-digit code only')

    const changed = await s.call('update_account', { id: 'ID-0001', append_notes: 'checked by smoke' })
    check(!changed.error && files('history').length > 0, 'update_account writes and keeps history/')

    const idOf = (r) => r.json?.created?.id
    const book = await s.call('create_note', { kind: 'notebook', title: 'Smoke' })
    const section = await s.call('create_note', { kind: 'section', title: 'Servers', parent_id: idOf(book) })
    const page = await s.call('create_note', {
      kind: 'page',
      title: 'Router',
      parent_id: idOf(section),
      markdown: '## Login\n\nuser `admin`, key `a*b*c_d`\n\n- [ ] rotate',
    })
    check(!page.error && Boolean(idOf(page)), 'create_note builds notebook → section → page')
    const appended = await s.call('update_page', { id: idOf(page), markdown: 'Rotated on Monday.' })
    check(!appended.error, 'update_page appends')
    const read = await s.call('read_page', { id: idOf(page) })
    check(
      read.text.includes('a*b*c_d') && read.text.includes('Rotated on Monday'),
      'read_page returns the page, literal values intact',
    )
    check(
      (await s.call('search_notes', { query: 'rotated' })).text.includes('Router'),
      'search_notes finds it by body text',
    )
    check((await s.call('list_notes')).text.includes('Servers'), 'list_notes shows the tree')
    const filed = await s.call('update_account', { id: 'ID-0002', list_id: idOf(section) })
    const sectionView = await s.call('read_page', { id: idOf(section) })
    check(
      !filed.error && /"kind":"account","title":"bob"/.test(sectionView.text),
      'an account can be filed in a section',
    )

    const gone = await s.call('delete_account', { id: 'ID-0002' })
    check(!gone.error && files('trash').length > 0, 'delete_account moves the account to trash/')
    const overview = await s.call('vault_overview')
    check(overview.json?.accounts === 1, 'vault_overview counts what is left')

    const missing = await s.call('get_account', { id: 'ID-0099' })
    check(missing.error && /search_accounts/.test(missing.text), 'an unknown id is explained, not crashed on')
    await s.close()
  }

  // --- the files are the on-drive format -----------------------------------------------------------------------
  {
    const items = files('items').filter((f) => String(f).endsWith('.json'))
    const item = JSON.parse(readFileSync(join(vault, 'items', String(items[0])), 'utf8'))
    check(
      items.length === 1 && item.formatVersion >= 1 && item.displayId === 'ID-0001',
      'items/ holds the account as JSON',
    )
    check(
      files('readable').length > 0 && existsSync(join(vault, 'index.json')),
      'readable copies and index.json are written',
    )
  }

  // --- manual review, answered in the client's dialog ----------------------------------------------------------
  {
    const no = await start(['--folder', vault, '--access', 'review'], 'refuse')
    const refused = await no.call('get_account', { id: 'ID-0001', include_secrets: true })
    check(no.asked.length === 1 && /ID-0001/.test(no.asked[0]), 'review: the dialog names the account')
    check(!refused.text.includes(PASSWORD), 'review: "Don\'t allow" gives no password')
    const tagged = await no.call('update_account', { id: 'ID-0001', tags: ['smoke', 'reviewed'] })
    check(!tagged.error && no.asked.length === 1, 'review: a change that leaves secrets alone is not asked about')
    await no.close()

    const closed = await start(['--folder', vault, '--access', 'review'], 'close')
    const dismissed = await closed.call('get_totp_code', { id: 'ID-0001' })
    check(closed.asked.length === 1 && !/\b\d{6}\b/.test(dismissed.text), 'review: closing the dialog counts as no')
    await closed.close()

    const yes = await start(['--folder', vault, '--access', 'review'], 'allow')
    const allowed = await yes.call('get_account', { id: 'ID-0001', include_secrets: true })
    check(yes.asked.length === 1 && allowed.text.includes(PASSWORD), 'review: "Allow" gives the password')
    const second = await yes.call('add_accounts', { text: 'carol@gmail.com----Carol-Pw3' })
    check(yes.asked.length === 2 && second.json?.created === 1, 'review: saving an account with a password asks too')
    await yes.close()
  }

  // --- no access ---------------------------------------------------------------------------------------------
  {
    const s = await start(['--folder', vault, '--access', 'deny'], 'allow')
    const denied = await s.call('get_account', { id: 'ID-0001', include_secrets: true })
    check(s.asked.length === 0 && !denied.text.includes(PASSWORD), 'deny: refused without asking')
    const blocked = await s.call('add_accounts', { text: 'dave@gmail.com----Dave-Pw4' })
    const dave = await s.call('search_accounts', { query: 'dave' })
    check(blocked.error && dave.json?.total === 0, 'deny: saving a password is refused, nothing written')
    const harmless = await s.call('search_accounts', { query: 'linda' })
    check(harmless.json?.total === 1, 'deny: everything else still works')
    await s.close()
  }

  // --- read-only, and a folder without a vault -----------------------------------------------------------------
  {
    const s = await start(['--folder', vault, '--read-only', '--access', 'full'])
    const names = (await s.client.listTools()).tools.map((t) => t.name)
    check(names.length === 7 && !names.includes('add_accounts'), '--read-only offers only the 7 reading tools')
    await s.close()

    const empty = await start(['--folder', join(root, 'nothing-here'), '--access', 'full'])
    const help = await empty.call('vault_overview')
    check(help.error && /--folder|login/.test(help.text), 'no vault: the assistant is told how to set one up')
    check(!existsSync(join(root, 'nothing-here', 'vault.json')), 'no vault: none is created without --init')
    await empty.close()
  }

  // --- what the user can look back at --------------------------------------------------------------------------
  {
    const audit = run('audit', '100').stdout
    check(
      /read password/.test(audit) && /REFUSED/.test(audit) && /deleted/.test(audit),
      'audit shows reads, refusals and deletes',
    )
    check(!audit.includes(PASSWORD) && !audit.includes(TOTP_SECRET), 'audit holds no secret')
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
process.exitCode = failures ? 1 : 0
