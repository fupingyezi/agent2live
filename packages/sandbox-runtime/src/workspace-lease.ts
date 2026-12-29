import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const LEASE_DIRECTORY = '.sandbox-leases'
const LEASE_WAIT_MS = 30_000
const MARKER = /^(work|collect)-([1-9]\d*)-[0-9a-f-]{36}$/u

type LeaseKind = 'work' | 'collect'
type Release = () => Promise<void>

export async function ensurePrivateDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0)
    throw new Error('unsafe sandbox directory')
}

function definitelyExited(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

async function removeMarker(path: string): Promise<void> {
  try {
    await rmdir(path)
  } catch {
    // A failed release is conservative: other processes retain the lease until this process exits.
  }
}

async function hasLiveLease(directory: string, kind: LeaseKind): Promise<boolean> {
  const entries = await readdir(directory)
  for (const entry of entries) {
    const match = MARKER.exec(entry)
    if (!match) throw new Error('unsafe sandbox lease entry')
    if (match[1] !== kind) continue
    if (!definitelyExited(Number(match[2]))) return true
    await removeMarker(join(directory, entry))
  }
  return false
}

async function publish(directory: string, kind: LeaseKind): Promise<Release> {
  const marker = join(directory, `${kind}-${process.pid}-${randomUUID()}`)
  await mkdir(marker, { mode: 0o700 })
  return () => removeMarker(marker)
}

/**
 * Writers publish before checking for collectors; collectors publish before checking for writers.
 * A collector never deletes while a writer could enter. Concurrent collectors are safe because
 * all writers wait for every collector to leave. Markers are unique and never expire by time.
 */
export async function acquireWorkspaceLease(base: string): Promise<Release> {
  const directory = join(base, LEASE_DIRECTORY)
  await ensurePrivateDirectory(directory)
  const deadline = Date.now() + LEASE_WAIT_MS
  while (true) {
    const release = await publish(directory, 'work')
    try {
      if (!(await hasLiveLease(directory, 'collect'))) return release
    } catch (error) {
      await release()
      throw error
    }
    await release()
    if (Date.now() >= deadline) throw new Error('sandbox workspace collection is busy')
    await delay(25)
  }
}

export async function withIdleWorkspaceLease(base: string, collect: () => Promise<void>): Promise<void> {
  const directory = join(base, LEASE_DIRECTORY)
  await ensurePrivateDirectory(directory)
  const release = await publish(directory, 'collect')
  try {
    if (!(await hasLiveLease(directory, 'work'))) await collect()
  } finally {
    await release()
  }
}
