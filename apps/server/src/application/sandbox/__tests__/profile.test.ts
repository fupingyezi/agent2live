import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildNodeArgs, buildSandboxProfile, deriveSandboxProfileVersion } from '@agent2live/sandbox-runtime'
import { RUNNER_SOURCE } from '../runner-source'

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
