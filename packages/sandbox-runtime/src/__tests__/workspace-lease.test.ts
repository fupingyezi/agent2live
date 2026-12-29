import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { collectNodeSandboxGarbage, withNodeSandboxWorkspace } from '../node-workspace'
import { withIdleWorkspaceLease } from '../workspace-lease'
import { beginExecutionLease } from '../execution-lease'

const roots: string[] = []
const children: ChildProcess[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
    }
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'a2l-process-lease-'))
  roots.push(root)
  return root
}

async function startWorker(root: string) {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `import { withNodeSandboxWorkspace } from './packages/sandbox-runtime/src/node-workspace.ts';
     import { writeFile } from 'node:fs/promises';
     import { join } from 'node:path';
     await withNodeSandboxWorkspace(process.argv[1], 'run', 'other', async ({ dirs }) => {
       await writeFile(join(dirs.output, 'sentinel'), 'active');
       process.stdout.write('ready\\n');
       process.stdin.resume();
       await new Promise(resolve => process.stdin.on('end', resolve));
     });`,
      root
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] }
  )
  children.push(child)
  const ready = once(child.stdout!, 'data')
  const exit = once(child, 'exit').then(() => {
    throw new Error('worker exited before ready')
  })
  await Promise.race([ready, exit])
  return child
}

describe('cross-process sandbox workspace lease', () => {
  it('preserves another live process workspace during startup collection and local cleanup', async () => {
    const root = await fixture()
    const child = await startWorker(root)
    const sentinel = join(root, 'sandbox', 'run', 'other', 'output', 'sentinel')
    await collectNodeSandboxGarbage(root)
    expect(await readFile(sentinel, 'utf8')).toBe('active')
    await withNodeSandboxWorkspace(root, 'run', 'local', async () => {})
    expect(await readFile(sentinel, 'utf8')).toBe('active')
    const exited = once(child, 'exit')
    child.stdin!.end()
    expect(await exited).toEqual([0, null])
  })

  it('collects abandoned workspace after the owning process exits', async () => {
    const root = await fixture()
    const child = await startWorker(root)
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
    await collectNodeSandboxGarbage(root)
    await expect(readFile(join(root, 'sandbox', 'run', 'other', 'output', 'sentinel'))).rejects.toMatchObject(
      {
        code: 'ENOENT'
      }
    )
  })
})

it('does not enter a workspace callback while a collector owns the idle gate', async () => {
  const root = await fixture()
  let release!: () => void
  let collecting!: () => void
  const entered = new Promise<void>((resolve) => {
    collecting = resolve
  })
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const collection = withIdleWorkspaceLease(root, async () => {
    collecting()
    await held
  })
  await entered
  let active = false
  const worker = withNodeSandboxWorkspace(root, 'run', 'local', async () => {
    active = true
  })
  try {
    await delay(75)
    expect(active).toBe(false)
  } finally {
    release()
    await collection
    await worker
  }
  expect(active).toBe(true)
})

it('refuses a symlinked lease directory instead of running without coordination', async () => {
  const root = await fixture()
  const outside = await fixture()
  await symlink(outside, join(root, '.sandbox-leases'))
  await expect(
    withNodeSandboxWorkspace(root, 'run', 'call', async () => {
      throw new Error('must not run')
    })
  ).rejects.toThrow('unsafe sandbox directory')
})

it('prunes both empty run directories when concurrent work in different runs finishes', async () => {
  const root = await fixture()
  let release!: () => void
  let entered!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const first = withNodeSandboxWorkspace(root, 'first', 'call', async () => {
    entered()
    await held
  })
  await started
  try {
    await withNodeSandboxWorkspace(root, 'second', 'call', async () => {})
  } finally {
    release()
    await first
  }
  await expect(access(join(root, 'sandbox'))).rejects.toMatchObject({ code: 'ENOENT' })
})

async function startDetachedExecution(root: string) {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `import { spawn } from 'node:child_process';
     import { writeFile } from 'node:fs/promises';
     import { join } from 'node:path';
     import { withNodeSandboxWorkspace } from './packages/sandbox-runtime/src/node-workspace.ts';
     import { executeNodeSandbox } from './packages/sandbox-runtime/src/node-runtime.ts';
     await withNodeSandboxWorkspace(process.argv[1], 'orphan', 'call', async (workspace) => {
       await writeFile(join(workspace.dirs.output, 'sentinel'), 'active');
       await executeNodeSandbox({
         workspace, runtime: { path: process.execPath, electronAsNode: false },
         extraReadPaths: [], entry: join(workspace.dirs.script, 'main.js'), deadlineMs: 60_000,
         timeoutMs: 60_000, signal: new AbortController().signal,
         spawnImpl: () => {
           const runner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 15000)'], {
             detached: true, stdio: 'ignore'
           });
           setImmediate(() => process.stdout.write(String(runner.pid) + '\\n'));
           return runner;
         }
       });
     });`,
      root
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )
  children.push(child)
  const ready = once(child.stdout!, 'data')
  const exit = once(child, 'exit').then(() => {
    throw new Error('host exited before spawn')
  })
  const [message] = await Promise.race([ready, exit])
  const pid = Number(String(message).trim())
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid child pid')
  return { child, pid }
}

function killDetached(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

it('keeps an orphaned detached child workspace until its process group exits', async () => {
  const root = await fixture()
  const { child, pid } = await startDetachedExecution(root)
  const sentinel = join(root, 'sandbox', 'orphan', 'call', 'output', 'sentinel')
  try {
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
    await collectNodeSandboxGarbage(root)
    expect(await readFile(sentinel, 'utf8')).toBe('active')
  } finally {
    killDetached(pid)
  }
  await expect
    .poll(
      async () => {
        await collectNodeSandboxGarbage(root)
        try {
          await access(sentinel)
          return 'retained'
        } catch {
          return 'collected'
        }
      },
      { timeout: 5000 }
    )
    .toBe('collected')
})

it('retains uncertain execution when the host could have crashed before recording a child PID', async () => {
  const root = await fixture()
  await withNodeSandboxWorkspace(root, 'run', 'call', async ({ root, dirs }) => {
    beginExecutionLease(root)
    await writeFile(join(dirs.output, 'sentinel'), 'uncertain')
  })
  await collectNodeSandboxGarbage(root)
  expect(await readFile(join(root, 'sandbox', 'run', 'call', 'output', 'sentinel'), 'utf8')).toBe('uncertain')
})
