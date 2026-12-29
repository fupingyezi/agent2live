import { describe, expect, it } from 'vitest'
import { AgentRuntimeError } from '../../agent/errors'
import { createToolRegistry } from '../../tools/registry'
import { createAskUserTool, type AskUserInput } from '../ask-user'

const questions = [{ id: 'q1', prompt: '选哪个方向？', type: 'choice' as const, options: ['左', '右'] }]

function context() {
  return {
    runId: 'arun_1',
    callId: 'call_1',
    signal: new AbortController().signal,
    clock: { now: () => 1000 },
    budget: { remainingContextTokens: 16_000 },
    snapshot: null
  }
}

async function runAskUser(tool: ReturnType<typeof createAskUserTool>, input: AskUserInput) {
  const registry = createToolRegistry()
  registry.register(tool)
  const prepared = registry.prepare({
    toolId: 'agent.ask_user',
    version: '1.0.0',
    argumentsJson: JSON.stringify(input),
    allowedTools: ['agent.ask_user']
  })
  if (!prepared.ok) return prepared
  return registry.executePrepared(prepared.call, context())
}

describe('agent.ask_user', () => {
  it('suspends and returns user answers', async () => {
    const outcome = await runAskUser(
      createAskUserTool(async () => ({
        answers: [{ questionId: 'q1', value: '左', usedDefault: false }]
      })),
      { questions, timeoutMs: 1000 }
    )
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect((outcome.output as { answers: Array<{ value: string }> }).answers[0]!.value).toBe('左')
    }
  })

  it('marks defaults when the suspension resolves with usedDefault', async () => {
    const outcome = await runAskUser(
      createAskUserTool(async () => ({
        answers: [{ questionId: 'q1', value: '左', usedDefault: true }]
      })),
      { questions, timeoutMs: 1000 }
    )
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect((outcome.output as { answers: Array<{ usedDefault: boolean }> }).answers[0]!.usedDefault).toBe(
        true
      )
    }
  })

  it('propagates suspension failures as AGENT_ASK_TIMED_OUT', async () => {
    const outcome = await runAskUser(
      createAskUserTool(async () => {
        throw new AgentRuntimeError('AGENT_ASK_TIMED_OUT')
      }),
      { questions, timeoutMs: 1000 }
    )
    expect(outcome).toMatchObject({ ok: false, code: 'AGENT_ASK_TIMED_OUT' })
  })

  it('rejects empty question lists', async () => {
    const outcome = await runAskUser(
      createAskUserTool(async () => ({ answers: [] })),
      {
        questions: [],
        timeoutMs: 1000
      } as never
    )
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_INPUT_INVALID' })
  })
})
