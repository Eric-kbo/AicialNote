import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  ConflictError,
  type FileMeta,
  normalizePath,
  type ReadResult,
  type StorageAdapter,
  StorageError,
  type WriteOptions,
} from '@aicialnote/storage'

/**
 * The vault as a folder on this computer, read and written with `node:fs`. Point it at the AicialNote folder a
 * desktop sync client (OneDrive, Google Drive for desktop) keeps in step with the cloud, or at a plain local folder.
 *
 * Writes are atomic: the text goes to a temporary file that is then renamed over the target, so a crash or a full
 * disk never leaves a half-written vault file behind.
 */
export class NodeFolderAdapter implements StorageAdapter {
  readonly kind = 'folder'

  constructor(readonly root: string) {}

  async list(dir: string): Promise<FileMeta[]> {
    const d = normalizePath(dir)
    let names: string[]
    try {
      const entries = await readdir(this.abs(d), { withFileTypes: true })
      names = entries.filter((e) => e.isFile() && !isTemp(e.name)).map((e) => e.name)
    } catch (err) {
      if (isNotFound(err)) return []
      throw wrap(err, d)
    }
    const out: FileMeta[] = []
    for (const name of names.sort()) {
      const path = d ? `${d}/${name}` : name
      const meta = await this.meta(path)
      if (meta) out.push(meta)
    }
    return out
  }

  async read(path: string): Promise<ReadResult | null> {
    const p = normalizePath(path)
    // The etag is taken before and after: a write that lands in between would otherwise pair old text with a new etag.
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await this.meta(p)
      if (!before) return null
      let text: string
      try {
        text = await readFile(this.abs(p), 'utf8')
      } catch (err) {
        if (isNotFound(err)) return null
        throw wrap(err, p)
      }
      const after = await this.meta(p)
      if (after?.etag === before.etag) return { text: stripBom(text), etag: before.etag }
    }
    throw new StorageError(`${p} keeps changing while it is read`)
  }

  async write(path: string, text: string, options: WriteOptions = {}): Promise<FileMeta> {
    const p = normalizePath(path)
    const target = this.abs(p)
    try {
      await mkdir(dirname(target), { recursive: true })
      if (options.ifMatch === null) {
        // "wx" fails when the file exists, so two creators can never both win.
        const handle = await open(target, 'wx').catch((err) => {
          if (isCode(err, 'EEXIST')) throw new ConflictError(p)
          throw err
        })
        try {
          await handle.writeFile(text, 'utf8')
          await handle.sync()
        } finally {
          await handle.close()
        }
      } else {
        if (options.ifMatch !== undefined) {
          const current = await this.meta(p)
          if (current?.etag !== options.ifMatch) throw new ConflictError(p, current?.etag)
        }
        const temp = `${target}.${randomBytes(4).toString('hex')}${TEMP_SUFFIX}`
        const handle = await open(temp, 'w')
        try {
          await handle.writeFile(text, 'utf8')
          await handle.sync()
        } finally {
          await handle.close()
        }
        try {
          await replace(temp, target)
        } catch (err) {
          await rm(temp, { force: true })
          throw err
        }
      }
    } catch (err) {
      if (err instanceof StorageError) throw err
      throw wrap(err, p)
    }
    const meta = await this.meta(p)
    if (!meta) throw new StorageError(`Cannot write ${p}`)
    return meta
  }

  async remove(path: string): Promise<void> {
    const p = normalizePath(path)
    try {
      await rm(this.abs(p), { force: true })
    } catch (err) {
      throw wrap(err, p)
    }
  }

  private abs(path: string) {
    return join(this.root, ...path.split('/').filter(Boolean))
  }

  private async meta(path: string): Promise<FileMeta | null> {
    try {
      const s = await stat(this.abs(path), { bigint: true })
      if (!s.isFile()) return null
      return {
        path,
        name: path.slice(path.lastIndexOf('/') + 1),
        // Nanosecond mtime plus size: two writes of the same length still get different etags.
        etag: `${s.mtimeNs}-${s.size}`,
        modifiedAt: new Date(Number(s.mtimeMs)).toISOString(),
        size: Number(s.size),
      }
    } catch (err) {
      if (isNotFound(err)) return null
      throw wrap(err, path)
    }
  }
}

const TEMP_SUFFIX = '.aicialnote-tmp'

/**
 * On Windows a rename fails while a sync client or a virus scanner holds the target open for a moment, so it is
 * retried for a couple of seconds before giving up.
 */
async function replace(temp: string, target: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, target)
      return
    } catch (err) {
      const busy = isCode(err, 'EPERM') || isCode(err, 'EBUSY') || isCode(err, 'EACCES')
      if (!busy || attempt >= 6) throw err
      await new Promise((resolve) => setTimeout(resolve, 40 * 2 ** attempt))
    }
  }
}

function isTemp(name: string) {
  return name.endsWith(TEMP_SUFFIX)
}

function stripBom(text: string) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function isCode(err: unknown, code: string) {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code
}

function isNotFound(err: unknown) {
  return isCode(err, 'ENOENT') || isCode(err, 'ENOTDIR')
}

function wrap(err: unknown, path: string) {
  const reason = err instanceof Error ? err.message : String(err)
  return new StorageError(`${path}: ${reason}`, undefined, { cause: err })
}
