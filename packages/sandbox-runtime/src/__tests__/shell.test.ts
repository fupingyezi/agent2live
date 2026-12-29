import { describe, expect, it } from 'vitest'
import { buildSandboxedCommand, SandboxShell } from '../shell'

describe('restricted shell', () => {
  it('keeps the command a single inner-shell argument', () => {
    const command = 'printf "%s" "$HOME"; echo "a;b"'
    const plan = buildSandboxedCommand(command, '/private/tmp/a2l-example')
    expect(plan.executable).toBe('/usr/bin/sandbox-exec')
    expect(plan.args.at(-1)).toBe(command)
    expect(plan.args[1]).toContain('(deny default)')
    expect(plan.args[1]).not.toContain('(allow network')
    expect(() => buildSandboxedCommand(command, '/tmp/a"b')).toThrow()
  })

  it('refuses an unsandboxed execution request', async () => {
    await expect(
      new SandboxShell().exec('printf ok', { shouldUseSandbox: false, signal: new AbortController().signal })
    ).rejects.toThrow('sandbox unavailable')
  })

  it.skipIf(process.platform !== 'darwin')('runs only when OS sandboxing is available', async (context) => {
    const shell = new SandboxShell()
    const available = await shell.availability()
    if (!available.available) {
      // The outer execution environment may forbid nested sandbox-exec.
      context.skip()
      return
    }
    const result = await shell.exec('printf ok; if printf forbidden > HEAD; then exit 9; fi', {
      shouldUseSandbox: true,
      signal: new AbortController().signal
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('ok')
  })
})
