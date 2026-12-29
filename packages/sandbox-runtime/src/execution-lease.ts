import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MARKER = '.execution-lease'

/** Publish before spawn. A host crash before the PID is recorded leaves a conservative pending marker. */
export function beginExecutionLease(root: string) {
  const marker = join(root, MARKER)
  writeFileSync(marker, 'pending', { flag: 'wx', mode: 0o600 })
  return {
    record(pid: number | undefined) {
      if (pid !== undefined) writeFileSync(marker, String(pid), { mode: 0o600 })
    },
    release() {
      try {
        unlinkSync(marker)
      } catch {
        // Keep a residual marker on storage failure, not a false indication of an idle workspace.
      }
    }
  }
}

/** Only a missing marker or a definitely absent detached process group permits collection. */
export function canCollectExecution(root: string): boolean {
  const marker = join(root, MARKER)
  let owner: string
  try {
    const info = lstatSync(marker)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 32) return false
    owner = readFileSync(marker, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
  if (!/^[1-9]\d*$/u.test(owner)) return false
  const pid = Number(owner)
  if (!Number.isSafeInteger(pid)) return false
  try {
    process.kill(-pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}
