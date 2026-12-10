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
  type SavedLogin,
  writeLogin,
} from './cloud'
import {
  ask,
  createGate,
  DEFAULT_MODE,
  fileModeStore,
  isMode,
  MODE_TEXT,
  MODES,
  type Mode,
  modeFilePath,
  type Prompt,
} from './grant'
import { type Access, createHandlers } from './handlers'
import { login, openBrowser } from './login'
import { NodeFolderAdapter } from './node-folder'
import { clientPrompt, createServer, SERVER_VERSION } from './server'
import { Vault, VaultMissingError } from './vault'

const DEFAULT_SERVER = 'https://aicialnotes.com'

const HELP = `aicialnote-mcp ${SERVER_VERSION}
Lets an AI assistant read and write your AicialNote vault through the Model Context Protocol (stdio).

Usage
  aicialnote-mcp login [google|microsoft]    sign in to your drive in the browser, once
  aicialnote-mcp logout                      forget that sign-in on this computer
  aicialnote-mcp --check                     show which vault would be used, then exit
  aicialnote-mcp access [full|review|deny]   what the assistant may do with passwords and 2FA (see below)
  aicialnote-mcp audit [count]               show what the assistant read and changed lately
  aicialnote-mcp [options]                   start the server (an MCP client does this for you)

Where the vault is, first match wins
  --folder <path>    A folder on this computer that contains vault.json.   env: AICIALNOTE_FOLDER
  (signed in)        The drive you signed in to with \`login\`.
  (found)            An AicialNote folder in the usual OneDrive / Google Drive locations on this computer.

Passwords and 2FA
  Everything else in the vault is open to the assistant. For passwords and 2FA you choose one of three modes,
  when you sign in or with \`access\`:
    full      Full access: the assistant reads, adds, changes and deletes them without asking.
    review    Manual review: you confirm every such operation. This is the mode until you choose.
    deny      No access: the assistant cannot touch them, and does not ask.
  \`access\` alone opens the choice in your browser; \`access review\` and \`access deny\` set it directly.

Options
  --access <mode>    Use this mode whatever was chosen, for setups where nobody can be asked.   env: AICIALNOTE_ACCESS
  --read-only       The assistant can look things up but not add, change or delete.   env: AICIALNOTE_READ_ONLY=1
  --init             Create a new, empty vault when there is none yet.
  --server <url>     For login: the AicialNote server to sign in through. Default ${DEFAULT_SERVER}
                     env: AICIALNOTE_SERVER
  --help, --version
`

interface Args {
  command: 'serve' | 'login' | 'logout' | 'audit' | 'access'
  provider?: CloudProvider
  folder?: string
  server: string
  /** From --access: the mode to use whatever the user chose. */
  forced?: Mode
  /** For the access command: the mode to set. Absent: ask in the browser. */
  setMode?: Mode
  auditCount: number
  readOnly: boolean
  init: boolean
  check: boolean
}

/** A mode given on the command line or in the environment. */
function modeArg(name: string, value: string | undefined): Mode | undefined {
  const mode = value?.trim().toLowerCase()
  if (!mode) return undefined
  if (!isMode(mode)) throw new Error(`${name} must be one of: ${MODES.join(', ')}`)
  return mode
}

function parseArgs(argv: string[], env: NodeJS.ProcessEnv): Args | 'help' | 'version' {
  const on = (v: string | undefined) => v !== undefined && /^(1|true|yes|on)$/i.test(v.trim())
  const args: Args = {
    command: 'serve',
    folder: env.AICIALNOTE_FOLDER?.trim() || undefined,
    server: env.AICIALNOTE_SERVER?.trim() || DEFAULT_SERVER,
    forced: modeArg('AICIALNOTE_ACCESS', env.AICIALNOTE_ACCESS),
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
    const commands = ['login', 'logout', 'audit', 'access'] as const
    const command = commands.find((c) => c === arg)
    if (i === 0 && command) args.command = command
    else if (args.command === 'login' && (arg === 'google' || arg === 'microsoft')) args.provider = arg
    else if (args.command === 'login' && arg === 'onedrive') args.provider = 'microsoft'
    else if (args.command === 'audit' && /^\d{1,5}$/.test(arg)) args.auditCount = Number(arg)
    else if (args.command === 'access' && isMode(arg)) args.setMode = arg
    else if (arg === '--access') args.forced = modeArg(arg, optionValue(arg, ++i))
    else if (arg.startsWith('--access=')) args.forced = modeArg('--access', arg.slice('--access='.length))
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

/** How a vault in the cloud is named to the user. Remembered answers are kept under this name. */
const cloudLabel = (saved: SavedLogin) =>
  `${PROVIDER_NAMES[saved.provider]}${saved.account.email ? ` (${saved.account.email})` : ''}`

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
      label: cloudLabel(saved),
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
  const modes = fileModeStore(modeFilePath(process.env, homedir()))
  const audit = createAuditLog(auditFilePath(process.env, homedir()), log)
  const describe = (mode: Mode) => `${MODE_TEXT[mode].en[0]}. ${MODE_TEXT[mode].en[1]}`

  const setMode = async (vaultLabel: string, mode: Mode, how: string) => {
    await modes.set(vaultLabel, mode)
    audit({ action: 'access_mode', detail: `${mode}, ${how}` })
    log(`Passwords and 2FA: ${describe(mode)}`)
    log('Change it at any time with: aicialnote-mcp access')
    await audit.flush()
  }

  /**
   * The one question of setting up: full access, manual review, or no access. Asked on a page in the browser,
   * where each mode is explained. Full access is only ever chosen there, never by a command-line argument, so
   * the person who accepts its risks is the one looking at them.
   */
  const chooseMode = async (vaultLabel: string) => {
    const current = await modes.get(vaultLabel)
    const pending = await ask({
      request: { type: 'mode', vault: vaultLabel, current },
      open: openBrowser,
      keepAlive: true,
    })
    log('One choice to make, on the page that just opened: what may your assistant do with passwords and 2FA?')
    log(`If the page did not open, visit: ${pending.url}`)
    const answer = await pending.answer
    if (isMode(answer)) return setMode(vaultLabel, answer, 'chosen in the browser')
    log(`Nobody answered the page, so it stays as it was: ${describe(current ?? DEFAULT_MODE)}`)
    log('To choose later: aicialnote-mcp access')
  }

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
    await chooseMode(cloudLabel(saved))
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

  const source = await findSource(args, loginFile, log)
  const vault = new Vault(source.storage)
  // Passwords and 2FA are governed by the mode, through the gate below; the flag in Access stays off.
  const access: Access = { secrets: false, writes: !args.readOnly }

  if (args.command === 'access') {
    // Tightening needs no ceremony. Full access is chosen on the page, where its risks are written out.
    if (args.setMode && args.setMode !== 'full') return setMode(source.label, args.setMode, 'set in the terminal')
    return chooseMode(source.label)
  }

  const chosen = await modes.get(source.label)
  const mode = args.forced ?? chosen ?? DEFAULT_MODE
  const secretsLine =
    `${MODE_TEXT[mode].en[0]}` +
    (args.forced ? ' (set by --access)' : chosen ? '' : ' (the default; choose with: aicialnote-mcp access)')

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
  // The question is asked through the server's connection to the client, which exists only after the handlers do.
  let prompt: Prompt | undefined
  const gate = createGate({
    vault: source.label,
    store: modes,
    forced: args.forced,
    open: openBrowser,
    prompt: async (question) => (prompt ? prompt(question) : 'unsupported'),
    onDecision: (decision, where, summary) => {
      if (decision === 'full') audit({ action: 'access_mode', detail: `full, chosen in the ${where}` })
      audit({ action: decision === 'refuse' ? 'refused' : 'confirmed', detail: `${summary} (in the ${where})` })
    },
  })
  const handlers = createHandlers(vault, access, audit, gate)
  const calls = new Set<Promise<unknown>>()
  const server = createServer(handlers, {
    access,
    missingVaultHelp: source.missingHelp,
    onCall: (work) => {
      calls.add(work)
      const forget = () => calls.delete(work)
      work.then(forget, forget)
    },
  })
  prompt = clientPrompt(server)
  await server.connect(new StdioServerTransport())

  // A vault in the cloud is read file by file the first time, which takes a while for a large one. Start now, so
  // the first question does not wait for it (or run into the client's timeout). Calls queue behind this read
  // instead of starting a second one. A failure here is reported by the first tool call, with its explanation.
  vault.snapshot().catch(() => {})

  // The client ends the server by closing stdin or with a signal. Let the tool calls in progress (and with them any
  // write) and the audit log finish first, but never hang on the way out: a call can be waiting for the user.
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    const settle = async () => {
      // Requests read just before stdin closed may still be on their way to a handler; give them a turn.
      for (;;) {
        await new Promise((r) => setImmediate(r))
        if (calls.size === 0) break
        await Promise.allSettled([...calls])
      }
      await vault.idle()
      await audit.flush()
    }
    const done = settle()
    const deadline = new Promise((r) => setTimeout(r, SHUTDOWN_GRACE_MS).unref())
    void Promise.race([done, deadline]).finally(() => process.exit(0))
  }
  process.stdin.on('end', stop)
  process.stdin.on('close', stop)
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

/** How long a write in progress may take to finish once the client has asked the server to stop. */
const SHUTDOWN_GRACE_MS = 10_000

main().catch((err) => {
  process.stderr.write(`[aicialnote-mcp] ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
