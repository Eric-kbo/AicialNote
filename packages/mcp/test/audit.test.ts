import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { auditFilePath, createAuditLog, readAudit } from '../src/audit'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aicialnote-audit-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('audit log', () => {
  it('appends one line per event, in order, and reads the newest back', async () => {
    const file = auditFilePath({ AICIALNOTE_CONFIG_DIR: join(dir, 'cfg') }, dir)
    const record = createAuditLog(
      file,
      () => {},
      () => new Date('2026-11-26T08:00:00Z'),
    )
    record({ action: 'read_secrets', account: 'ID-0001', name: 'linda' })
    record({ action: 'update', account: 'ID-0001', name: 'linda', detail: 'status' })
    record({ action: 'delete', account: 'ID-0002', name: 'mark' })
    await record.flush()

    const lines = (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(lines).toEqual([
      { time: '2026-11-26T08:00:00.000Z', action: 'read_secrets', account: 'ID-0001', name: 'linda' },
      { time: '2026-11-26T08:00:00.000Z', action: 'update', account: 'ID-0001', name: 'linda', detail: 'status' },
      { time: '2026-11-26T08:00:00.000Z', action: 'delete', account: 'ID-0002', name: 'mark' },
    ])
    const shown = await readAudit(file, 2)
    expect(shown).toHaveLength(2)
    expect(shown[0]).toMatch(/changed\s+ID-0001 linda {2}\(status\)/)
    expect(shown[1]).toMatch(/deleted\s+ID-0002 mark$/)
    expect(await readAudit(join(dir, 'missing.log'), 5)).toEqual([])
  })

  it('starts a new file when the log has grown large, keeping the old one', async () => {
    const file = join(dir, 'mcp-audit.log')
    await writeFile(file, 'x'.repeat(2 * 1024 * 1024 + 1))
    const record = createAuditLog(file, () => {})
    record({ action: 'add', account: 'ID-0003' })
    await record.flush()
    expect((await readFile(file, 'utf8')).trim().split('\n')).toHaveLength(1)
    expect((await readFile(`${file}.1`, 'utf8')).length).toBeGreaterThan(2 * 1024 * 1024)
  })

  it('never fails a tool call when the log cannot be written', async () => {
    const complaints: string[] = []
    // A file where a folder is expected makes every write fail.
    await writeFile(join(dir, 'blocked'), '')
    const record = createAuditLog(join(dir, 'blocked', 'mcp-audit.log'), (line) => complaints.push(line))
    record({ action: 'add', account: 'ID-0001' })
    record({ action: 'add', account: 'ID-0002' })
    await record.flush()
    expect(complaints).toHaveLength(1)
  })
})
