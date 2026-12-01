import { appendFile, mkdir, readFile, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AuditEntry } from './handlers'

const MAX_BYTES = 2 * 1024 * 1024

export function auditFilePath(env: NodeJS.ProcessEnv, home: string) {
  return join(env.AICIALNOTE_CONFIG_DIR?.trim() || join(home, '.aicialnote'), 'mcp-audit.log')
}

/**
 * A record, on the owner's computer, of what the assistant did with the vault: which accounts' secrets it read,
 * and what it added, changed or deleted. One JSON object per line. It never holds a password, a code or any field
 * value, only the account's id and name, so the log itself is not worth stealing.
 *
 * The log is for looking back after something seemed off. It must never get in the way: a line that cannot be
 * written is reported once on stderr and the tool call goes on.
 */
export function createAuditLog(file: string, log: (line: string) => void, now: () => Date = () => new Date()) {
  let queue: Promise<void> = Promise.resolve()
  let complained = false

  const write = async (entry: AuditEntry) => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    // Keep one older file, so the log cannot grow without bound.
    const size = await stat(file).then(
      (s) => s.size,
      () => 0,
    )
    if (size > MAX_BYTES) await rename(file, `${file}.1`)
    await appendFile(file, `${JSON.stringify({ time: now().toISOString(), ...entry })}\n`, { mode: 0o600 })
  }

  const record = (entry: AuditEntry) => {
    queue = queue
      .then(() => write(entry))
      .catch((err) => {
        if (complained) return
        complained = true
        log(`The audit log could not be written (${err instanceof Error ? err.message : String(err)}): ${file}`)
      })
  }
  /** Resolves when everything recorded so far is on disk. */
  record.flush = () => queue
  return record
}

const LABELS: Record<AuditEntry['action'], string> = {
  read_secrets: 'read password / 2FA',
  read_2fa_code: 'read 2FA code',
  confirmed: 'user confirmed',
  refused: 'user REFUSED',
  access_mode: 'access mode set',
  add: 'added',
  update: 'changed',
  delete: 'deleted',
  note_create: 'note created',
  note_update: 'note changed',
}

/** The newest lines of the log, for `aicialnote-mcp audit`. */
export async function readAudit(file: string, count: number): Promise<string[]> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  return text
    .split('\n')
    .filter(Boolean)
    .slice(-count)
    .map((line) => {
      try {
        const e = JSON.parse(line) as AuditEntry & { time: string }
        const when = new Date(e.time).toLocaleString()
        const what = [e.account, e.name].filter(Boolean).join(' ')
        return `${when}  ${(LABELS[e.action] ?? e.action).padEnd(20)} ${what}${e.detail ? `  (${e.detail})` : ''}`
      } catch {
        return line
      }
    })
}
