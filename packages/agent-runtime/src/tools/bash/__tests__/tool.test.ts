import { describe, expect, it, vi } from 'vitest'
import { BASH_TOOL_ID, createBashTool, type ShellExecutor } from '../tool'
import { createToolRegistry } from '../../registry'

function fixture(available = true) {
  let enabled = true
  const shell: ShellExecutor = {
    availability: vi.fn(async () => ({ available })),
    exec: vi.fn(async () => ({ exitCode: 0, stdout: 'ok', stderr: '', termination: null }))
  }
  const registry = createToolRegistry([], { isEnabled: () => enabled })
  registry.register(createBashTool(shell))
  const prepare = () =>
    registry.prepare({
      toolId: BASH_TOOL_ID,
      version: '1.0.0',
      argumentsJson: JSON.stringify({ command: 'printf ok' }),
      allowedTools: [BASH_TOOL_ID]
    })
  const context = {
    runId: 'run',
    callId: 'call',
    signal: new AbortController().signal,
    clock: { now: () => 1 },
    budget: { remainingContextTokens: 1000 },
    snapshot: null
  }
  return {
    registry,
    shell,
    context,
    prepare,
    disable: () => {
      enabled = false
    }
  }
}

describe('Bash tool', () => {
  it('declares mandatory approval and calls the host only with isolation required', async () => {
    const { registry, shell, context, prepare } = fixture()
    expect(registry.resolve(BASH_TOOL_ID)).toMatchObject({ approval: 'always', requiresApproval: true })
    const prepared = prepare()
    if (!prepared.ok) throw new Error(prepared.code)
    expect(await registry.executePrepared(prepared.call, context)).toMatchObject({ ok: true })
    expect(shell.exec).toHaveBeenCalledWith('printf ok', {
      shouldUseSandbox: true,
      signal: expect.any(AbortSignal)
    })
  })

  it('does not execute if the isolation probe fails', async () => {
    const { registry, shell, context, prepare } = fixture(false)
    const prepared = prepare()
    if (!prepared.ok) throw new Error(prepared.code)
    expect(await registry.executePrepared(prepared.call, context)).toMatchObject({
      ok: false,
      code: 'SANDBOX_UNAVAILABLE'
    })
    expect(shell.exec).not.toHaveBeenCalled()
  })

  it('rechecks the setting after preparation and before execution', async () => {
    const { registry, shell, context, prepare, disable } = fixture()
    const prepared = prepare()
    if (!prepared.ok) throw new Error(prepared.code)
    disable()
    expect(await registry.executePrepared(prepared.call, context)).toMatchObject({
      ok: false,
      code: 'AGENT_TOOL_NOT_ALLOWED'
    })
    expect(shell.exec).not.toHaveBeenCalled()
  })
})
