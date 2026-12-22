import { randomUUID } from 'node:crypto'
import { constants, type BigIntStats, type Dirent } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  fileGrantTargetSchema,
  fileRootSchema,
  type FileGrantTarget,
  type FileRoot,
  type FileSource
} from '@agent2live/contracts'

export interface FileAccess {
  sessionId?: string | null
  definitionId?: string
  scope?: { kind: string; id: string }
  signal?: AbortSignal
  runId?: string
}

interface Grant {
  target: FileGrantTarget
  root: FileRoot
  directory: string
  identity: BigIntStats
}

export interface FileEntry {
  path: string
  kind: 'directory' | 'file'
}

const MAX_FILE_BYTES = 1024 * 1024

const excluded =
  /^(?:node_modules|vendor|__pycache__|venv|bower_components|id_(?:rsa|dsa|ecdsa|ed25519).*|.*(?:credential|password|secret|token|private[_-]?key).*|.*\.(?:p12|pfx|pem|key|jks|keystore|kdbx))$/i

function allowed(name: string): boolean {
  return !!name && !name.startsWith('.') && !/[\\/:\x00-\x1f]|[. ]$/.test(name) && !excluded.test(name)
}

function visibleEntry(item: Dirent, relative: string): FileEntry | null {
  if (!allowed(item.name) || !(item.isFile() || item.isDirectory())) return null
  const path = relative ? relative + '/' + item.name : item.name
  return path.length <= 1024 ? { path, kind: item.isDirectory() ? 'directory' : 'file' } : null
}

function same(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
}

function matches(target: FileGrantTarget, ctx: FileAccess): boolean {
  return (
    target.definitionId === ctx.definitionId &&
    target.scope.kind === ctx.scope?.kind &&
    target.scope.id === ctx.scope.id &&
    (target.sessionId === null || target.sessionId === ctx.sessionId)
  )
}

export class FileAccessError extends Error {}

function denied(): never {
  throw new FileAccessError('文件未授权、授权已撤销或路径不可用，请重新选择目录。')
}

/** 真实路径和目录身份只保存在宿主内存中。每次访问都必须匹配同一份授权。 */
export class FileGrantService {
  private readonly grants = new Map<string, Grant>()
  private readonly references = new Map<string, FileSource[]>()

  async grant(input: FileAccess, directory: string, deadline = Infinity): Promise<FileRoot> {
    const target = fileGrantTargetSchema.parse({
      definitionId: input.definitionId,
      sessionId: input.sessionId,
      scope: input.scope
    })
    const resolved = await realpath(directory)
    const identity = await lstat(resolved, { bigint: true })
    if (Date.now() >= deadline || !identity.isDirectory() || !allowed(basename(resolved))) denied()
    for (const grant of this.grants.values()) {
      if (matches(grant.target, target) && grant.directory === resolved && same(identity, grant.identity))
        return grant.root
    }
    if (this.list(target).length >= 20) throw new FileAccessError('该范围最多选择 20 个目录。')
    const root = fileRootSchema.parse({ rootId: randomUUID(), name: basename(resolved) })
    this.grants.set(root.rootId, { root, target, directory: resolved, identity })
    return root
  }

  revoke(rootId: string): void {
    this.grants.delete(rootId)
  }

  catalog() {
    return Array.from(this.grants.values(), ({ target, root }) => ({ target, ...root }))
  }

  list(ctx: FileAccess): FileRoot[] {
    return Array.from(this.grants.values())
      .filter(({ target }) => matches(target, ctx))
      .map(({ root }) => root)
  }

  private require(ctx: FileAccess, rootId: string): Grant {
    if (ctx.signal?.aborted) throw new FileAccessError('文件操作已取消或超时。')
    const grant = this.grants.get(rootId)
    if (!grant || !matches(grant.target, ctx)) denied()
    return grant
  }

  assertGranted(ctx: FileAccess, rootId: string): void {
    this.require(ctx, rootId)
  }

  record(ctx: FileAccess, rootId: string, lines: { path: string; line: number }[]): void {
    const { root } = this.require(ctx, rootId)
    if (!ctx.runId || !lines.length) return
    const refs = this.references.get(ctx.runId) ?? []
    for (const { path, line } of lines) {
      if (refs.length >= 20) break
      if (!refs.some((ref) => ref.rootId === rootId && ref.path === path && ref.line === line)) {
        refs.push({ ...root, path, line })
      }
    }
    this.references.set(ctx.runId, refs)
    if (this.references.size > 256) this.references.delete(this.references.keys().next().value!)
  }

  sources(runId: string): FileSource[] {
    return [...(this.references.get(runId) ?? [])]
  }

  private async check(ctx: FileAccess, rootId: string, relative: string) {
    const grant = this.require(ctx, rootId)
    const parts = relative === '' ? [] : relative.split('/')
    if (relative.length > 1024 || parts.some((part) => !allowed(part))) denied()
    const path = join(grant.directory, ...parts)
    const identity = await lstat(path, { bigint: true })
    if (
      identity.isSymbolicLink() ||
      (await realpath(path)) !== path ||
      !same(grant.identity, await lstat(grant.directory, { bigint: true }))
    )
      denied()
    this.assertGranted(ctx, rootId)
    return { path, identity }
  }

  async entries(ctx: FileAccess, rootId: string, relative: string): Promise<FileEntry[]> {
    try {
      const { path, identity } = await this.check(ctx, rootId, relative)
      if (!identity.isDirectory()) denied()
      const entries: FileEntry[] = []
      let count = 0
      for await (const item of await opendir(path)) {
        this.assertGranted(ctx, rootId)
        if (++count > 10000) throw new FileAccessError('目录过大，请选择更小的子目录。')
        const entry = visibleEntry(item, relative)
        if (entry) entries.push(entry)
      }
      if (!same(identity, (await this.check(ctx, rootId, relative)).identity)) denied()
      return entries.sort((a, b) => (a.path < b.path ? -1 : a.path === b.path ? 0 : 1))
    } catch (error) {
      if (error instanceof FileAccessError) throw error
      denied()
    }
  }

  async readText(ctx: FileAccess, rootId: string, relative: string): Promise<string> {
    try {
      const { path, identity } = await this.check(ctx, rootId, relative)
      if (!identity.isFile() || identity.nlink !== 1n) denied()
      if (identity.size > MAX_FILE_BYTES) throw new FileAccessError('仅支持 1 MiB 内的 UTF-8 文本文件。')
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        // 打开前后的真实路径和文件句柄必须指向同一对象，避免目录在检查和打开之间被替换。
        const verify = async () => {
          const actual = await handle.stat({ bigint: true })
          if (
            !same(identity, actual) ||
            actual.ctimeNs !== identity.ctimeNs ||
            actual.nlink !== 1n ||
            !same(identity, (await this.check(ctx, rootId, relative)).identity)
          )
            denied()
        }
        await verify()
        const bytes = Buffer.alloc(Number(identity.size))
        let offset = 0
        while (offset < bytes.length) {
          this.assertGranted(ctx, rootId)
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset)
          if (!bytesRead) denied()
          offset += bytesRead
        }
        await verify()
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text)) throw new FileAccessError('无法读取二进制文件。')
        return text
      } finally {
        await handle.close()
        this.assertGranted(ctx, rootId)
      }
    } catch (error) {
      if (error instanceof FileAccessError) throw error
      denied()
    }
  }
}
