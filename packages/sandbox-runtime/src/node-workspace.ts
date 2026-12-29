import { lstat, mkdir, realpath, readdir } from 'node:fs/promises'
import { rmdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { removeTree } from './cleanup'

export interface NodeSandboxDirs {
  input: string
  script: string
  runtime: string
  output: string
  evidence: string
}

export interface NodeSandboxWorkspace {
  root: string
  dirs: NodeSandboxDirs
}

function safeSegment(value: string): boolean {
  return value.length > 0 && value !== '.' && value !== '..' && !/[/\\\x00,]/u.test(value)
}

export function validateNodeSandboxPath(
  dataDir: string,
  runId: string,
  callId: string
): 'run_id' | 'run_root' | null {
  if (!safeSegment(runId) || !safeSegment(callId)) return 'run_id'
  return dataDir.includes(',') ? 'run_root' : null
}

function keepRuns(): boolean {
  return process.env.AGENT2LIVE_SANDBOX_KEEP_RUNS === '1'
}

async function ensurePrivateDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0)
    throw new Error('unsafe sandbox directory')
}

const activeParents = new Map<string, number>()
const garbageCollections = new Map<string, Promise<void>>()

function retain(parent: string): void {
  activeParents.set(parent, (activeParents.get(parent) ?? 0) + 1)
}

function release(parent: string): void {
  const remaining = (activeParents.get(parent) ?? 1) - 1
  if (remaining > 0) activeParents.set(parent, remaining)
  else activeParents.delete(parent)
}

function removeEmptyParents(root: string): void {
  const parent = dirname(root)
  if (activeParents.has(parent)) return
  let current = parent
  for (let depth = 0; depth < 2; depth++) {
    if ([...activeParents.keys()].some((path) => dirname(path) === current)) return
    try {
      rmdirSync(current)
    } catch {
      return
    }
    current = dirname(current)
  }
}

/** The callback owns only the newly created workspace; it remains open until verification/ingestion finishes. */
export async function withNodeSandboxWorkspace<T>(
  dataDir: string,
  runId: string,
  callId: string,
  work: (workspace: NodeSandboxWorkspace) => Promise<T>
): Promise<T> {
  const base = await realpath(dataDir)
  if (validateNodeSandboxPath(base, runId, callId)) throw new Error('unsafe sandbox directory')
  const sandbox = join(base, 'sandbox')
  const parent = join(sandbox, runId)
  // GC and lease acquisition share the canonical root. Register the lease before any further I/O.
  while (garbageCollections.has(base)) await garbageCollections.get(base)
  retain(parent)
  const root = join(parent, callId)
  let owned = false
  try {
    await ensurePrivateDirectory(sandbox)
    await ensurePrivateDirectory(parent)
    // A pre-existing call directory is not owned by this invocation.
    await mkdir(root, { mode: 0o700 })
    owned = true
    const dirs = {
      input: join(root, 'input'),
      script: join(root, 'script'),
      runtime: join(root, 'runtime'),
      output: join(root, 'output'),
      evidence: join(root, 'evidence')
    }
    for (const dir of Object.values(dirs)) await mkdir(dir, { mode: 0o700 })
    return await work({ root, dirs })
  } finally {
    if (owned && !keepRuns()) {
      try {
        await removeTree(root)
      } catch {
        // 保留残留目录，不能改写已经确定的执行结果。
      }
    }
    release(parent)
    if (owned && !keepRuns()) removeEmptyParents(root)
  }
}

/** Startup-only cleanup; do not follow a linked sandbox root into business data. */
export async function collectNodeSandboxGarbage(dataDir: string): Promise<void> {
  if (keepRuns()) return
  let base: string
  try {
    base = await realpath(dataDir)
  } catch {
    return
  }
  const existing = garbageCollections.get(base)
  if (existing) return existing
  const collection = collectInactiveRoots(join(base, 'sandbox'))
  garbageCollections.set(base, collection)
  try {
    await collection
  } finally {
    garbageCollections.delete(base)
  }
}

async function collectInactiveRoots(root: string): Promise<void> {
  let entries
  try {
    const info = await lstat(root)
    if (!info.isDirectory() || info.isSymbolicLink()) return
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (activeParents.has(path)) continue
    try {
      await removeTree(path)
    } catch {
      // 单个残留目录清不掉时保留，下次启动重试。
    }
  }
  if ([...activeParents.keys()].some((path) => dirname(path) === root)) return
  try {
    rmdirSync(root)
  } catch {
    // 仍有内容或已被删除。
  }
}
