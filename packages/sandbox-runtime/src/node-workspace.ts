import { lstat, mkdir, realpath, readdir } from 'node:fs/promises'
import { rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { removeTree } from './cleanup'
import { canCollectExecution } from './execution-lease'
import { acquireWorkspaceLease, ensurePrivateDirectory, withIdleWorkspaceLease } from './workspace-lease'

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

function tryRemoveEmpty(path: string): void {
  try {
    rmdirSync(path)
  } catch {
    // Non-empty or concurrently removed directories are retained.
  }
}

async function safeEntries(root: string) {
  try {
    const info = await lstat(root)
    if (!info.isDirectory() || info.isSymbolicLink()) return []
    return await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
}

async function pruneEmptyParents(root: string): Promise<void> {
  for (const entry of await safeEntries(root)) {
    if (entry.isDirectory()) tryRemoveEmpty(join(root, entry.name))
  }
  tryRemoveEmpty(root)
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
  const release = await acquireWorkspaceLease(base)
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
    if (owned && !keepRuns() && canCollectExecution(root)) {
      try {
        await removeTree(root)
      } catch {
        // 保留残留目录，不能改写已经确定的执行结果。
      }
    }
    await release()
    if (owned && !keepRuns()) {
      try {
        await withIdleWorkspaceLease(base, () => pruneEmptyParents(sandbox))
      } catch {
        // Leave empty parents for startup collection when lease acquisition fails.
      }
    }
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
  try {
    await withIdleWorkspaceLease(base, () => collectInactiveRoots(join(base, 'sandbox')))
  } catch {
    // Unsafe or unavailable lease storage must not permit uncoordinated deletion.
  }
}

async function removeInactiveCall(path: string, isDirectory: boolean): Promise<void> {
  try {
    if (!isDirectory || canCollectExecution(path)) await removeTree(path)
  } catch {
    // Leave a failed or still-active workspace for the next startup collection.
  }
}

async function collectInactiveRoots(root: string): Promise<void> {
  for (const entry of await safeEntries(root)) {
    const path = join(root, entry.name)
    if (!entry.isDirectory()) {
      await removeInactiveCall(path, false)
      continue
    }
    for (const call of await safeEntries(path)) {
      await removeInactiveCall(join(path, call.name), call.isDirectory())
    }
    tryRemoveEmpty(path)
  }
  tryRemoveEmpty(root)
}
