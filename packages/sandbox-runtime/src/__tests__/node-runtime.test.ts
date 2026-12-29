import { mkdtemp, mkdir, access, symlink, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as runtime from '../index'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'a2l-node-runtime-test-'))
  roots.push(root)
  return root
}

describe('Node sandbox workspace ownership', () => {
  it('keeps files available to the host callback and cleans up on failure', async () => {
    const root = await fixture()
    expect(runtime).toHaveProperty('withNodeSandboxWorkspace')
    const scope = runtime.withNodeSandboxWorkspace
    let output = ''
    await expect(
      scope(root, 'run', 'call', async ({ dirs }) => {
        output = join(dirs.output, 'test.txt')
        await writeFile(output, 'test')
        expect(await readFile(output, 'utf8')).toBe('test')
        throw new Error('host failed')
      })
    ).rejects.toThrow('host failed')
    await expect(access(output)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects a symlinked run directory without touching its target', async () => {
    const root = await fixture()
    const outside = await fixture()
    await mkdir(join(root, 'sandbox'), { mode: 0o700 })
    await writeFile(join(outside, 'sentinel'), 'unchanged')
    await symlink(outside, join(root, 'sandbox', 'run'))
    expect(runtime).toHaveProperty('withNodeSandboxWorkspace')
    await expect(
      runtime.withNodeSandboxWorkspace(root, 'run', 'call', async () => {
        throw new Error('must never enter')
      })
    ).rejects.toThrow('unsafe sandbox directory')
    expect(await readFile(join(outside, 'sentinel'), 'utf8')).toBe('unchanged')
  })
})

it('builds a restricted node invocation with only the explicit child environment', async () => {
  const dataDir = await fixture()
  expect(runtime).toHaveProperty('buildNodeSandboxInvocation')
  await runtime.withNodeSandboxWorkspace(dataDir, 'run', 'call', async (workspace) => {
    const invocation = runtime.buildNodeSandboxInvocation({
      workspace,
      runtime: { path: '/opt/node/bin/node', electronAsNode: false },
      extraReadPaths: [],
      entry: join(workspace.dirs.script, 'main.js'),
      deadlineMs: 1000
    })
    expect(invocation.executable).toBe('/usr/bin/sandbox-exec')
    expect(invocation.args).toContain('--permission')
    expect(invocation.args).toContain('--allow-fs-write=' + workspace.dirs.output)
    expect(invocation.args.at(-1)).toBe(join(workspace.dirs.runtime, 'runner.mjs'))
    expect(invocation.options.env).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: workspace.root,
      TMPDIR: workspace.dirs.output,
      A2L_RUN_ROOT: workspace.root,
      A2L_ENTRY: join(workspace.dirs.script, 'main.js'),
      A2L_DEADLINE_MS: '1000'
    })
  })
})

it('does not collect a workspace while a host callback still has an active lease', async () => {
  const root = await fixture()
  await runtime.withNodeSandboxWorkspace(root, 'run', 'call', async ({ dirs }) => {
    const file = join(dirs.output, 'sentinel')
    await writeFile(file, 'active')
    await runtime.collectNodeSandboxGarbage(root)
    expect(await readFile(file, 'utf8')).toBe('active')
  })
  await expect(access(join(root, 'sandbox', 'run', 'call'))).rejects.toMatchObject({ code: 'ENOENT' })
})
