import { access } from 'node:fs/promises'
import { createServer } from 'node:net'
import { describe, expect, it } from 'vitest'
import { buildSandboxedCommand, SandboxShell } from '../shell'

async function nativeShell(context: { skip: () => void }): Promise<SandboxShell | null> {
  const shell = new SandboxShell()
  if ((await shell.availability()).available) return shell
  if (process.env.A2L_REQUIRE_OS_SANDBOX === '1') throw new Error('OS sandbox required')
  context.skip()
  return null
}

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
    const shell = await nativeShell(context)
    if (!shell) return
    const result = await shell.exec('printf ok; if printf forbidden > HEAD; then exit 9; fi', {
      shouldUseSandbox: true,
      signal: new AbortController().signal
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('ok')
  })
})

describe('Bash native isolation', () => {
  it.skipIf(process.platform !== 'darwin')(
    'denies a loopback TCP connection to a listening test server',
    async (context) => {
      const shell = await nativeShell(context)
      if (!shell) return
      let connections = 0
      const server = createServer((socket) => {
        connections++
        socket.destroy()
      })
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(0, '127.0.0.1', resolve)
        })
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('expected TCP server')
        const result = await shell.exec(
          `if (echo probe > /dev/tcp/127.0.0.1/${address.port}) 2>/dev/null; then exit 9; fi; printf denied`,
          { shouldUseSandbox: true, signal: new AbortController().signal }
        )
        expect(result).toMatchObject({ exitCode: 0, stdout: 'denied', termination: null })
        expect(connections).toBe(0)
      } finally {
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }
  )

  it.skipIf(process.platform !== 'darwin')(
    'kills a cancelled process and removes its private working directory',
    async (context) => {
      const shell = await nativeShell(context)
      if (!shell) return
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 1000)
      try {
        const result = await shell.exec('printf "%s\n" "$HOME"; while :; do :; done', {
          shouldUseSandbox: true,
          signal: controller.signal
        })
        expect(result.termination).toBe('abort')
        expect(result.stdout).toContain('a2l-shell-')
        await expect(access(result.stdout.trim())).rejects.toMatchObject({ code: 'ENOENT' })
      } finally {
        clearTimeout(timer)
      }
    }
  )

  it.skipIf(process.platform !== 'darwin')(
    'times out a running process and removes its private working directory',
    async (context) => {
      const shell = await nativeShell(context)
      if (!shell) return
      const result = await shell.exec('printf "%s\n" "$HOME"; while :; do :; done', {
        shouldUseSandbox: true,
        signal: new AbortController().signal
      })
      expect(result.termination).toBe('timeout')
      expect(result.stdout).toContain('a2l-shell-')
      await expect(access(result.stdout.trim())).rejects.toMatchObject({ code: 'ENOENT' })
    },
    25_000
  )
})
