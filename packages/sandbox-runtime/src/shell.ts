import { spawn } from 'node:child_process'
import { mkdtemp, realpath, chmod, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { waitForChild, killProcessGroup } from './process'
import { removeTree } from './cleanup'

const binaries = [
  '/bin/bash',
  '/bin/cat',
  '/bin/ls',
  '/bin/pwd',
  '/bin/echo',
  '/usr/bin/head',
  '/usr/bin/tail',
  '/usr/bin/wc',
  '/usr/bin/sort',
  '/usr/bin/uniq',
  '/usr/bin/grep',
  '/usr/bin/sed',
  '/usr/bin/printf',
  '/usr/bin/cut'
]

function profile(root: string) {
  if (/["\\\x00-\x1f\x7f]/u.test(root)) throw new Error('invalid sandbox root')
  const executable = binaries.map((path) => `(literal "${path}")`).join(' ')
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-fork)',
    `(allow process-exec ${executable})`,
    '(allow sysctl-read)',
    '(allow file-read-metadata)',
    `(allow file-read* ${executable} (subpath "${root}") (literal "/") (literal "/dev/null") (subpath "/usr/lib") (subpath "/System/Library"))`,
    // 首版命令工作区只读；仅允许标准输出，避免不受约束的磁盘写入。
    '(allow file-write* (literal "/dev/null"))'
  ].join('\n')
}

export function buildSandboxedCommand(command: string, root: string) {
  return {
    executable: '/usr/bin/sandbox-exec',
    args: ['-p', profile(root), '/bin/bash', '--noprofile', '--norc', '-c', command]
  }
}

export interface ShellResult {
  exitCode: number | null
  stdout: string
  stderr: string
  termination: 'timeout' | 'abort' | 'limit' | null
}

export class SandboxShell {
  async exec(
    command: string,
    options: { shouldUseSandbox: boolean; signal: AbortSignal }
  ): Promise<ShellResult> {
    if (!options.shouldUseSandbox || process.platform !== 'darwin' || options.signal.aborted) {
      throw new Error('sandbox unavailable')
    }
    const root = await mkdtemp(join(await realpath(tmpdir()), 'a2l-shell-'))
    try {
      await chmod(root, 0o700)
      const plan = buildSandboxedCommand(command, root)
      if (options.signal.aborted) throw new Error('sandbox cancelled')
      const child = spawn(plan.executable, plan.args, {
        cwd: root,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: '/bin:/usr/bin', HOME: root, TMPDIR: root, LC_ALL: 'C' }
      })
      try {
        const result = await waitForChild(child, 15_000, options.signal)
        return {
          exitCode: result.exitCode,
          stdout: result.stdout.preview(12_000),
          stderr: result.stderr.preview(4_000),
          termination: result.termination
        }
      } finally {
        killProcessGroup(child)
      }
    } finally {
      await removeTree(root)
    }
  }

  async availability(): Promise<{ available: boolean }> {
    if (process.platform !== 'darwin') return { available: false }
    let probeRoot: string | undefined
    try {
      probeRoot = await mkdtemp(join(await realpath(tmpdir()), 'a2l-shell-probe-'))
      const probe = join(probeRoot, 'sentinel')
      await writeFile(probe, 'outside-sandbox', { mode: 0o600 })
      // The probe must establish both execution and isolation, not merely availability of sandbox-exec.
      const quoted = "'" + probe.replaceAll("'", "'\\''") + "'"
      const result = await this.exec(
        `if /bin/cat ${quoted} >/dev/null 2>&1; then exit 9; fi; if (printf forbidden > HEAD) 2>/dev/null; then exit 10; fi; printf a2l-sandbox-ready`,
        { shouldUseSandbox: true, signal: new AbortController().signal }
      )
      return {
        available:
          result.exitCode === 0 && result.stdout === 'a2l-sandbox-ready' && result.termination === null
      }
    } catch {
      return { available: false }
    } finally {
      if (probeRoot !== undefined) await removeTree(probeRoot).catch(() => undefined)
    }
  }
}
