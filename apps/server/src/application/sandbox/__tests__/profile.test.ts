import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildNodeArgs, buildSandboxProfile, deriveSandboxProfileVersion } from '../profile'
import { RUNNER_SOURCE } from '../runner-source'

const root = '/tmp/run-root'
const nodePath = '/opt/node/bin/node'

describe('buildSandboxProfile', () => {
  it('denies by default and allows only the run root paths', () => {
    const profile = buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: [] })
    expect(profile).toContain('(version 1)')
    expect(profile).toContain('(deny default)')
    expect(profile).toContain(`(allow process-exec (literal "${nodePath}"))`)
    expect(profile).toContain(`(subpath "${root}/input")`)
    expect(profile).toContain(`(subpath "${root}/output")`)
    expect(profile).toContain(`(subpath "${root}/evidence")`)
  })

  it('never allows network', () => {
    const profile = buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: [] })
    expect(profile).not.toContain('network')
  })

  it('includes extra read paths for host libraries', () => {
    const profile = buildSandboxProfile({
      runRoot: root,
      nodePath,
      extraReadPaths: ['/app/node_modules/sharp']
    })
    expect(profile).toContain('(subpath "/app/node_modules/sharp")')
  })

  it('keeps output and evidence readable while writes stay scoped', () => {
    const profile = buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: [] })
    const readStart = profile.indexOf('(allow file-read*')
    const writeStart = profile.indexOf('(allow file-write*')
    expect(readStart).toBeGreaterThanOrEqual(0)
    expect(writeStart).toBeGreaterThan(readStart)
    const readBlock = profile.slice(readStart, writeStart)
    const writeBlock = profile.slice(writeStart)
    expect(readBlock).toContain(`(subpath "${root}/output")`)
    expect(readBlock).toContain(`(subpath "${root}/evidence")`)
    expect(writeBlock).not.toContain(`(subpath "${root}/input")`)
    expect(writeBlock).not.toContain(`(subpath "${root}/script")`)
    expect(writeBlock).not.toContain(`(subpath "${root}/runtime")`)
  })

  it('grants the dyld root and the system read paths', () => {
    const profile = buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: [] })
    expect(profile).toContain('(literal "/")')
    expect(profile).toContain('(subpath "/usr/lib")')
    expect(profile).toContain('(subpath "/System/Library/Frameworks")')
    expect(profile).toContain('(subpath "/System/Library/PrivateFrameworks")')
    expect(profile).toContain('(subpath "/System/Library/OpenSSL")')
  })

  it('targets only the node binary for process-exec', () => {
    const profile = buildSandboxProfile({
      runRoot: root,
      nodePath,
      extraReadPaths: ['/app/node_modules/sharp']
    })
    expect(profile.split('\n').filter((line) => line.includes('process-exec'))).toEqual([
      `(allow process-exec (literal "${nodePath}"))`
    ])
  })

  it('allows neither signals nor process-fork', () => {
    const profile = buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: [] })
    expect(profile).not.toContain('(allow signal)')
    expect(profile).not.toContain('process-fork')
  })

  it('rejects paths containing quotes', () => {
    expect(() => buildSandboxProfile({ runRoot: '/tmp/a"b', nodePath, extraReadPaths: [] })).toThrow()
  })

  it('rejects paths containing newlines', () => {
    expect(() => buildSandboxProfile({ runRoot: '/tmp/a\nb', nodePath, extraReadPaths: [] })).toThrow()
  })

  it('rejects control characters and backslashes in every interpolated path', () => {
    expect(() => buildSandboxProfile({ runRoot: '/tmp/a\tb', nodePath, extraReadPaths: [] })).toThrow()
    expect(() => buildSandboxProfile({ runRoot: '/tmp/a\rb', nodePath, extraReadPaths: [] })).toThrow()
    expect(() => buildSandboxProfile({ runRoot: '/tmp/run-root\\', nodePath, extraReadPaths: [] })).toThrow()
    expect(() => buildSandboxProfile({ runRoot: root, nodePath: '/opt/no"de', extraReadPaths: [] })).toThrow()
    expect(() =>
      buildSandboxProfile({ runRoot: root, nodePath: '/opt/node\\', extraReadPaths: [] })
    ).toThrow()
    expect(() => buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: ['/app/a"b'] })).toThrow()
    expect(() => buildSandboxProfile({ runRoot: root, nodePath, extraReadPaths: ['/app/a\nb'] })).toThrow()
  })
})

describe('buildNodeArgs', () => {
  it('scopes fs permissions to the run root', () => {
    const args = buildNodeArgs({ runRoot: root, maxOldSpaceMb: 512 })
    expect(args).toContain('--permission')
    expect(args).toContain(`--allow-fs-read=${root}`)
    expect(args).toContain(`--allow-fs-write=${root}/output`)
    expect(args).toContain(`--allow-fs-write=${root}/evidence`)
    expect(args).toContain('--max-old-space-size=512')
    expect(args).toContain('--experimental-strip-types')
  })

  it('does not grant child-process or worker permissions', () => {
    const args = buildNodeArgs({ runRoot: root, maxOldSpaceMb: 512 })
    expect(args.join(' ')).not.toContain('--allow-child-process')
    expect(args.join(' ')).not.toContain('--allow-worker')
  })

  it('emits one read root per extra runtime path', () => {
    const args = buildNodeArgs({
      runRoot: root,
      maxOldSpaceMb: 512,
      extraReadPaths: ['/app/Contents/Frameworks', '/app/Contents/Resources']
    })
    expect(args.filter((arg) => arg.startsWith('--allow-fs-read='))).toEqual([
      `--allow-fs-read=${root}`,
      '--allow-fs-read=/app/Contents/Frameworks',
      '--allow-fs-read=/app/Contents/Resources'
    ])
  })
})

describe('deriveSandboxProfileVersion', () => {
  it('derives a Node profile from the runtime major', () => {
    expect(deriveSandboxProfileVersion({ electronAsNode: false, nodeVersion: '22.23.2' })).toBe(
      'node22-typescript/1'
    )
  })

  it('distinguishes the Electron embedded Node runtime', () => {
    expect(deriveSandboxProfileVersion({ electronAsNode: true, nodeVersion: '24.21.0' })).toBe(
      'electron-node24-typescript/1'
    )
  })
})

describe('sandbox smoke', () => {
  it.skipIf(process.platform !== 'darwin')(
    'runs the runner under sandbox-exec and verifies evidence hashes',
    () => {
      // Node 的 permission 模型在解析入口时会对路径做 realpath；tmpdir 的 /var 符号链接会触发越界读取拒绝。
      const runRoot = mkdtempSync(join(realpathSync(tmpdir()), 'a2l-sandbox-'))
      try {
        for (const dir of ['input', 'output', 'evidence', 'script', 'runtime']) {
          mkdirSync(join(runRoot, dir))
        }
        writeFileSync(
          join(runRoot, 'profile.sbpl'),
          buildSandboxProfile({ runRoot, nodePath: process.execPath, extraReadPaths: [] })
        )
        writeFileSync(join(runRoot, 'runtime', 'runner.mjs'), RUNNER_SOURCE)
        writeFileSync(
          join(runRoot, 'script', 'main.mjs'),
          [
            "import { writeFileSync } from 'node:fs'",
            'export async function main(ctx) {',
            "  writeFileSync(ctx.output('out.txt'), 'hello sandbox')",
            "  return { outputs: [{ name: 'out.txt', mediaType: 'text/plain' }], notes: ['smoke'] }",
            '}',
            ''
          ].join('\n')
        )
        const args = [
          ...buildNodeArgs({ runRoot, maxOldSpaceMb: 512 }),
          join(runRoot, 'runtime', 'runner.mjs')
        ]
        const child = spawnSync(
          '/usr/bin/sandbox-exec',
          ['-f', join(runRoot, 'profile.sbpl'), process.execPath, ...args],
          {
            env: { A2L_RUN_ROOT: runRoot, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
            encoding: 'utf8',
            timeout: 15_000
          }
        )
        expect(child.status, `${child.stderr}\n${child.error?.message ?? ''}`).toBe(0)
        const evidence = JSON.parse(readFileSync(join(runRoot, 'evidence', 'result.json'), 'utf8')) as {
          outputs: Array<{ name: string; mediaType: string; sha256: string; bytes: number }>
          notes: string[]
          metrics: { heapUsedBytes: number }
        }
        const bytes = readFileSync(join(runRoot, 'output', 'out.txt'))
        expect(evidence.outputs).toEqual([
          {
            name: 'out.txt',
            mediaType: 'text/plain',
            sha256: createHash('sha256').update(bytes).digest('hex'),
            bytes: bytes.length
          }
        ])
        expect(evidence.notes).toEqual(['smoke'])
        expect(typeof evidence.metrics.heapUsedBytes).toBe('number')
      } finally {
        rmSync(runRoot, { recursive: true, force: true })
      }
    }
  )
})
