import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { staticToolUI } from '../../operations/presentation'
import { assembleToolPool } from '../assemble'
import { defineTool } from '../definition'

function tool(id: string) {
  return defineTool({
    id,
    version: '1.0.0',
    description: 'test',
    ui: staticToolUI('other', 'test'),
    inputSchema: z.object({}),
    outputSchema: z.object({}),
    sideEffect: 'none',
    approval: 'never',
    concurrency: 'safe',
    timeoutMs: 1000,
    maxOutputBytes: 1000,
    execute: async () => ({})
  })
}

function input(overrides: Partial<Parameters<typeof assembleToolPool>[0]> = {}) {
  return {
    handles: [tool('test.one')],
    allowedTools: ['test.one'],
    hooks: [],
    options: {},
    artifacts: undefined,
    skills: [],
    skillRuntime: () => {
      throw new Error('must not load skill runtime')
    },
    readResult: async () => null,
    askUser: undefined,
    ...overrides
  }
}

it('rejects duplicate sources even when a setting currently disables the tool', () => {
  expect(() =>
    assembleToolPool(
      input({
        handles: [tool('test.one'), tool('test.one')],
        options: { isEnabled: () => false }
      })
    )
  ).toThrow('TOOL_DUPLICATE')
})

it('reserves runtime-owned tool IDs even when their factories are not available', () => {
  expect(() =>
    assembleToolPool(input({ handles: [tool('artifact.read')], allowedTools: ['artifact.read'] }))
  ).toThrow('TOOL_DUPLICATE')
})

it('never constructs a conditional tool when disabled and rechecks revocation before execution', async () => {
  const askUser = vi.fn(() => tool('agent.ask_user'))
  let enabled = true
  const registry = assembleToolPool(
    input({
      allowedTools: ['test.one', 'agent.ask_user'],
      askUser,
      options: { isEnabled: (id) => enabled && id !== 'agent.ask_user' }
    })
  )
  expect(askUser).not.toHaveBeenCalled()
  expect(registry.listFor(['test.one', 'agent.ask_user']).map((item) => item.id)).toEqual(['test.one'])
  const result = registry.prepare({
    toolId: 'test.one',
    version: '1.0.0',
    argumentsJson: '{}',
    allowedTools: ['test.one']
  })
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('preparation failed')
  enabled = false
  expect(
    await registry.executePrepared(result.call, {
      runId: 'run',
      callId: 'call',
      signal: new AbortController().signal,
      budget: { remainingContextTokens: 1000 },
      snapshot: null,
      clock: { now: () => 1 }
    })
  ).toMatchObject({ ok: false, code: 'AGENT_TOOL_NOT_ALLOWED' })
})
