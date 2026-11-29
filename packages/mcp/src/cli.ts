import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createVaultMeta, resolveLocale } from '@aicialnote/core'
import type { StorageAdapter } from '@aicialnote/storage'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { auditFilePath, createAuditLog, readAudit } from './audit'
import {
  type CloudProvider,
  checkServerUrl,
  cloudStorage,
  loginFilePath,
  PROVIDER_NAMES,
  readLogin,
  removeLogin,
  writeLogin,
} from './cloud'
import { ask, createGate, fileGrantStore, grantFilePath } from './grant'
import { type Access, createHandlers } from './handlers'
import { login, openBrowser } from './login'
import { NodeFolderAdapter } from './node-folder'
import { createServer, SERVER_VERSION } from './server'
import { Vault, VaultMissingError } from './vault'

const DEFAULT_SERVER = 'https://aicialnotes.com'

const HELP = `aicialnote-mcp ${SERVER_VERSION}
Lets an AI assistant read and write your AicialNote vault through the Model Context Protocol (stdio).

Usage
  aicialnote-mcp login [google|microsoft]    sign in to your drive in the browser, once
  aicialnote-mcp logout                      forget that sign-in on this computer
  aicialnote-mcp --check                     show which vault would be used, then exit
  aicialnote-mcp authorize                   let assistants read passwords and 2FA codes (asks in the browser)
  aicialnote-mcp revoke                      turn that off again
  aicialnote-mcp audit [count]               show what the assistant read and changed lately
  aicialnote-mcp [options]                   start the server (an MCP client does this for you)

Where the vault is, first match wins
  --folder <path>    A folder on this computer that contains vault.json.   env: AICIALNOTE_FOLDER
  (signed in)        The drive you signed in to with \`login\`.
  (found)            An AicialNote folder in the usual OneDrive / Google Drive locations on this computer.

Options
  --allow-secrets    Let the assistant read passwords and 2FA codes without asking you first. Normally it asks
                     once, on a page in your browser, and everything else in the vault is open to it anyway.
                     Whatever it reads is sent to the company that runs it.   env: AICIALNOTE_ALLOW_SECRETS=1
  --read-only        The assistant can look things up but not add, change or delete.   env: AICIALNOTE_READ_ONLY=1
  --init             Create a new, empty vault when there is none yet.
  --server <url>     For login: the AicialNote server to sign in through. Default ${DEFAULT_SERVER}
                     env: AICIALNOTE_SERVER
  --help, --version
`

interface Args {
  command: 'serve' | 'login' | 'logout' | 'audit' | 'authorize' | 'revoke'
  provider?: CloudProvider
  folder?: string
  server: string
  allowSecrets: boolean
  auditCount: number
  readOnly: boolean
  init: boolean
  check: boolean
}

function parseArgs(argv: string[], env: NodeJS.ProcessEnv): Args | 'help' | 'version' {
  const on = (v: string | undefined) => v !== undefined && /^(1|true|yes|on)$/i.test(v.trim())
  const args: Args = {
    command: 'serve',
    folder: env.AICIALNOTE_FOLDER?.trim() || undefined,
    server: env.AICIALNOTE_SERVER?.trim() || DEFAULT_SERVER,
    allowSecrets: on(env.AICIALNOTE_ALLOW_SECRETS),
    auditCount: 50,
    readOnly: on(env.AICIALNOTE_READ_ONLY),
    init: false,
    check: false,
  }
  const optionValue = (name: string, i: number) => {
    const value = argv[i]
    if (!value) throw new Error(`${name} needs a value`)
    return value
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') return 'help'
    if (arg === '--version' || arg === '-v') return 'version'
    const commands = ['login', 'logout', 'audit', 'authorize', 'revoke'] as const
    const command = commands.find((c) => c === arg)
    if (i === 0 && command) args.command = command
    else if (args.command === 'login' && (arg === 'google' || arg === 'microsoft')) args.provider = arg
    else if (args.command === 'login' && arg === 'onedrive') args.provider = 'microsoft'
    else if (args.command === 'audit' && /^\d{1,5}$/.test(arg)) args.auditCount = Number(arg)
    else if (arg === '--allow-secrets') args.allowSecrets = true
    else if (arg === '--read-only') args.readOnly = true
    else if (arg === '--init') args.init = true
    else if (arg === '--check') args.check = true
    else if (arg === '--folder') args.folder = optionValue(arg, ++i)
    else if (arg.startsWith('--folder=')) args.folder = arg.slice('--folder='.length)
    else if (arg === '--server') args.server = optionValue(arg, ++i)
    else if (arg.startsWith('--server=')) args.server = arg.slice('--server='.length)
    else throw new Error(`Unknown option ${arg}. Try --help.`)
  }
  return args
}

const isVault = (dir: string) => existsSync(join(dir, 'vault.json'))

function subfolders(dir: string): string[] {
  try {
    return readdirSync(dir)
      .map((name) => join(dir, name))
      .filter((p) => {
        try {
          return statSync(p).isDirectory()
        } catch {
          return false
        }
      })
  } catch {
    return []
  }
}

/**
 * Where a desktop sync client puts the vault. OneDrive keeps an app's folder under "Apps" (the name is translated,
 * "应用" in Chinese) and names it after the app registration, so every folder in there is checked for vault.json.
 * Google Drive for desktop mounts "My Drive" on a drive letter (Windows) or under CloudStorage (macOS).
 */
function findVaultFolders(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const roots = new Set<string>()
  for (const key of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) if (env[key]) roots.add(env[key]!)
  roots.add(join(home, 'OneDrive'))
  roots.add(join(home, 'Google Drive'))
  for (const dir of subfolders(join(home, 'Library', 'CloudStorage'))) roots.add(dir)
  if (process.platform === 'win32') for (const letter of 'DEFGHIJKLMNOPQRSTUVWXYZ') roots.add(`${letter}:\\`)

  const found = new Set<string>()
  for (const root of roots) {
    // Google Drive shows "My Drive" (translated) one level down; OneDrive starts at the root itself.
    for (const base of [root, ...subfolders(root).filter((p) => /my drive|我的云端硬盘|マイドライブ/i.test(p))]) {
      const candidates = [
        join(base, 'AicialNote'),
        ...subfolders(base)
          .filter((p) => /[\\/](apps|应用|應用程式)$/i.test(p))
          .flatMap(subfolders),
      ]
      for (const dir of candidates) if (isVault(dir)) found.add(dir)
    }
  }
  return [...found]
}

/** Where the vault is and how to describe it. */
interface Source {
  storage: StorageAdapter
  /** For people: "E:\AicialNote", "Google Drive (a@gmail.com)". */
  label: string
  /** What to tell the assistant when vault.json is missing. */
  missingHelp: string
}

const SETUP =
  'Tell the user to do one of these, then restart the assistant: run `aicialnote-mcp login` to sign in to the ' +
  'Google Drive or OneDrive that holds their vault; or pass `--folder <path>` (or set AICIALNOTE_FOLDER) with the ' +
  'folder on this computer that contains vault.json.'

async function findSource(args: Args, loginFile: string, log: (line: string) => void): Promise<Source> {
  if (args.folder) {
    const folder = resolve(args.folder)
    return {
      storage: new NodeFolderAdapter(folder),
      label: folder,
      missingHelp: `There is no AicialNote vault in ${folder} (vault.json is missing). ${SETUP}`,
    }
  }
  const saved = await readLogin(loginFile)
  if (saved) {
    const drive = PROVIDER_NAMES[saved.provider]
    return {
      storage: cloudStorage(loginFile, saved),
      label: `${drive}${saved.account.email ? ` (${saved.account.email})` : ''}`,
      missingHelp:
        `Signed in to ${drive}, but there is no AicialNote vault in it yet. Tell the user to open AicialNote in ` +
        'the browser and sign in with the same account once, or to start this server once with `--init` to ' +
        'create an empty vault.',
    }
  }
  const detected = findVaultFolders()
  if (detected.length > 1)
    log(`Several vaults found, using the first. Pass --folder to choose: ${detected.join(' | ')}`)
  const folder = detected[0]
  return {
    // A folder that does not exist reads as "no vault", so the tools answer with setup help instead of crashing.
    storage: new NodeFolderAdapter(folder ?? join(homedir(), '.aicialnote', 'no-vault')),
    label: folder ?? 'not found',
    missingHelp: `No AicialNote vault was found on this computer and nobody is signed in. ${SETUP}`,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2), process.env)
  if (args === 'help') return void process.stdout.write(HELP)
  if (args === 'version') return void process.stdout.write(`${SERVER_VERSION}\n`)

  // stdout carries the protocol, so everything meant for a person goes to stderr.
  const log = (line: string) => process.stderr.write(`[aicialnote-mcp] ${line}\n`)
  const loginFile = loginFilePath(process.env, homedir())

  if (args.command === 'login') {
    const saved = await login({ server: checkServerUrl(args.server), provider: args.provider, log })
    const stored = await writeLogin(loginFile, saved)
    log(`Signed in to ${PROVIDER_NAMES[saved.provider]} as ${saved.account.email || saved.account.name || 'unknown'}.`)
    log('If that is not your account, run `aicialnote-mcp logout` and sign in again.')
    log(
      stored === 'encrypted'
        ? `The sign-in is kept in ${loginFile}, encrypted for your Windows account. It does not work on another computer.`
        : `The sign-in is kept in ${loginFile}, readable only by you. Treat that file like a password.`,
    )
    log('It ends by itself after 90 days without use.')
    return
  }
  if (args.command === 'audit') {
    const file = auditFilePath(process.env, homedir())
    const lines = await readAudit(file, args.auditCount)
    process.stdout.write(lines.length ? `${lines.join('\n')}\n` : `Nothing recorded yet (${file}).\n`)
    return
  }
  if (args.command === 'logout') {
    await removeLogin(loginFile)
    log(
      'Signed out on this computer. To withdraw the access itself, remove AicialNote in your Google or Microsoft account settings.',
    )
    return
  }

  const grants = fileGrantStore(grantFilePath(process.env, homedir()))
  if (args.command === 'revoke') {
    const count = await grants.clear()
    log(
      count
        ? 'Done. Assistants can no longer read passwords and 2FA codes; they will have to ask again.'
        : 'Nothing to turn off: no assistant was allowed to read passwords.',
    )
    if (args.allowSecrets) log('Note: --allow-secrets / AICIALNOTE_ALLOW_SECRETS is set here and still allows it.')
    return
  }

  const source = await findSource(args, loginFile, log)
  const vault = new Vault(source.storage)
  const access: Access = { secrets: args.allowSecrets, writes: !args.readOnly }
  const audit = createAuditLog(auditFilePath(process.env, homedir()), log)

  if (args.command === 'authorize') {
    if (await grants.has(source.label)) return void log(`Already allowed for ${source.label}.`)
    const pending = await ask({ vault: source.label, session: false, open: openBrowser, keepAlive: true })
    log('A page opened in your browser. Decide there. If it did not open, visit:')
    log(pending.url)
    const decision = await pending.decision
    if (decision === 'always') {
      await grants.add(source.label)
      audit({ action: 'secrets_allowed', detail: 'from the terminal' })
      log(`Allowed: assistants can read passwords and 2FA codes of ${source.label}. Turn it off with: revoke`)
    } else {
      log(decision === 'deny' ? 'Not allowed. Passwords stay hidden.' : 'Nobody answered. Nothing was changed.')
    }
    await audit.flush()
    return
  }

  const secretsLine = access.secrets
    ? 'readable by the assistant (--allow-secrets)'
    : (await grants.has(source.label))
      ? 'readable by the assistant (you allowed it; `revoke` turns it off)'
      : 'hidden until you allow it (the assistant will ask, or run `authorize`)'

  if (args.init) {
    const locale = resolveLocale(Intl.DateTimeFormat().resolvedOptions().locale)
    const { created } = await vault.remote.initMeta(createVaultMeta(locale))
    log(created ? `Created a new vault in ${source.label}` : `${source.label} already holds a vault; left as it is.`)
  }

  if (args.check) {
    try {
      const snap = await vault.snapshot()
      process.stdout.write(
        `Vault: ${source.label}\n` +
          `Accounts: ${snap.items.length}\nNotes: ${snap.notes.length}\n` +
          `Passwords and 2FA codes: ${secretsLine}\n` +
          `Writing: ${access.writes ? 'enabled' : 'disabled'}\n` +
          `Audit log: ${auditFilePath(process.env, homedir())}\n` +
          (snap.unreadable.length ? `Unreadable files: ${snap.unreadable.join(', ')}\n` : ''),
      )
    } catch (err) {
      if (!(err instanceof VaultMissingError)) throw err
      process.stdout.write(`${source.missingHelp}\n`)
      process.exitCode = 1
    }
    return
  }

  log(`Vault: ${source.label}`)
  log(`Passwords and 2FA codes: ${secretsLine}. Writing ${access.writes ? 'enabled' : 'disabled'}.`)
  const gate = createGate({
    vault: source.label,
    store: grants,
    open: openBrowser,
    onDecision: (decision) =>
      audit({ action: decision === 'deny' ? 'secrets_denied' : 'secrets_allowed', detail: decision }),
  })
  const handlers = createHandlers(vault, access, audit, gate)
  const server = createServer(handlers, { access, missingVaultHelp: source.missingHelp })
  await server.connect(new StdioServerTransport())
}

main().catch((err) => {
  process.stderr.write(`[aicialnote-mcp] ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
