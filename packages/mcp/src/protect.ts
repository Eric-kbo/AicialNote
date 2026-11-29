import { execFile } from 'node:child_process'
import { join } from 'node:path'

/**
 * Encrypts a small secret so that only this user on this computer can read it back.
 *
 * On Windows this is DPAPI, the system service browsers use for saved passwords: the key belongs to the Windows
 * account and never leaves the machine. A protected file copied to another computer, read by another user, or
 * pulled out of a backup is noise. It does not stop a program already running as this user; nothing stored on
 * disk can.
 *
 * Elsewhere there is no equivalent that works without extra software, so the file relies on its owner-only
 * permissions (0600), which Unix systems do enforce.
 */
export interface Protector {
  scheme: string
  protect(text: string): Promise<string>
  unprotect(data: string): Promise<string>
}

const PREFIX =
  "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $in=[Console]::In.ReadToEnd().Trim(); "
const SCOPE = '[Security.Cryptography.DataProtectionScope]::CurrentUser'
const PROTECT =
  `${PREFIX}$bytes=[Text.Encoding]::UTF8.GetBytes($in); ` +
  `[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($bytes,$null,${SCOPE})))`
const UNPROTECT =
  `${PREFIX}$bytes=[Convert]::FromBase64String($in); ` +
  `[Console]::Out.Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,${SCOPE})))`

/**
 * Runs a fixed script in Windows PowerShell. The secret goes in through stdin, never on the command line, where
 * other programs could see it. The full path keeps a `powershell.exe` planted earlier in PATH from being run.
 */
function powershell(script: string, input: string): Promise<string> {
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve, reject) => {
    const child = execFile(
      exe,
      ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', script],
      { windowsHide: true, timeout: 20_000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout.trim()) reject(new Error('Windows data protection is not available'))
        else resolve(stdout.trim())
      },
    )
    child.stdin?.end(input)
  })
}

export function osProtector(platform: NodeJS.Platform = process.platform): Protector | null {
  if (platform !== 'win32') return null
  return {
    scheme: 'dpapi',
    protect: (text) => powershell(PROTECT, text),
    unprotect: (data) => powershell(UNPROTECT, data),
  }
}
