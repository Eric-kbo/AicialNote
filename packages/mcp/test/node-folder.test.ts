import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConflictError } from '@aicialnote/storage'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NodeFolderAdapter } from '../src/node-folder'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aicialnote-mcp-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('NodeFolderAdapter', () => {
  // The same checks as `conformance` in packages/storage/test/adapters.test.ts.
  it('follows the adapter contract', async () => {
    const storage = new NodeFolderAdapter(dir)
    expect(await storage.read('items/missing.json')).toBeNull()
    expect(await storage.list('items')).toEqual([])

    const a = await storage.write('items/a.json', '{"v":1}', { ifMatch: null })
    await expect(storage.write('items/a.json', 'x', { ifMatch: null })).rejects.toBeInstanceOf(ConflictError)
    const b = await storage.write('items/a.json', '{"v":2}', { ifMatch: a.etag })
    await expect(storage.write('items/a.json', 'x', { ifMatch: a.etag })).rejects.toBeInstanceOf(ConflictError)
    expect(await storage.read('items/a.json')).toEqual({ text: '{"v":2}', etag: b.etag })
    expect((await storage.list('items')).map((f) => f.path)).toEqual(['items/a.json'])

    await storage.remove('items/a.json')
    await storage.remove('items/a.json')
    expect(await storage.read('items/a.json')).toBeNull()
  })

  it('refuses a conditional write to a file that is gone, and leaves a failed write without a trace', async () => {
    const storage = new NodeFolderAdapter(dir)
    await expect(storage.write('items/a.json', 'x', { ifMatch: 'anything' })).rejects.toBeInstanceOf(ConflictError)
    expect(await storage.list('items')).toEqual([])
  })

  it('gives a rewrite of the same length a new etag and leaves no temporary files', async () => {
    const storage = new NodeFolderAdapter(dir)
    const a = await storage.write('notes/n.json', 'aaaa')
    const b = await storage.write('notes/n.json', 'bbbb')
    expect(b.etag).not.toBe(a.etag)
    expect(await readdir(join(dir, 'notes'))).toEqual(['n.json'])
    expect(await readFile(join(dir, 'notes', 'n.json'), 'utf8')).toBe('bbbb')
  })

  it('lists files only, skips half-written temporary files, and reads past a byte order mark', async () => {
    const storage = new NodeFolderAdapter(dir)
    await storage.write('items/a.json', '{}')
    await storage.write('items/sub/b.json', '{}')
    await writeFile(join(dir, 'items', 'a.json.1a2b3c4d.aicialnote-tmp'), 'half')
    await writeFile(join(dir, 'items', 'bom.json'), '﻿{"v":1}')
    expect((await storage.list('items')).map((f) => f.name)).toEqual(['a.json', 'bom.json'])
    expect((await storage.read('items/bom.json'))?.text).toBe('{"v":1}')
  })

  it('rejects paths that leave the vault folder', async () => {
    const storage = new NodeFolderAdapter(dir)
    await expect(storage.write('../outside.json', 'x')).rejects.toThrow(/Invalid path/)
  })
})
