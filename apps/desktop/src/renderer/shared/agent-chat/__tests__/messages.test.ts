import { describe, expect, it } from 'vitest'
import type { AgentSessionMessage } from '@agent2live/contracts'
import { agentMessageDisplays, dialogueMessageDisplays, projectAgentMessages } from '../messages'

function message(overrides: Partial<AgentSessionMessage>): AgentSessionMessage {
  return {
    id: 'msg_1',
    role: 'user',
    source: 'input',
    text: '',
    at: 1,
    runId: 'run_1',
    ...overrides
  } as AgentSessionMessage
}

describe('agentMessageDisplays', () => {
  it('shows only the intent line from a layer task context', () => {
    const displays = agentMessageDisplays(
      [
        message({
          text: '## task\nintent=让脸更柔和\ndocumentId=doc_1 kind=layers\n\n## layers\nlayer=face'
        })
      ],
      { intentKey: 'intent' }
    )

    expect(displays).toEqual([{ id: 'msg_1', renderKey: 'input:run_1', role: 'user', text: '让脸更柔和' }])
  })

  it('extracts the feedback section for preparation runs', () => {
    const displays = agentMessageDisplays(
      [message({ text: '## target\ntarget=costume\n\n## feedback\n头发再长一点\n\n## subject\n(none)' })],
      { intentKey: 'feedback' }
    )

    expect(displays[0]?.text).toBe('头发再长一点')
  })

  it('summarizes assistant proposals and board prompts', () => {
    const displays = agentMessageDisplays(
      [
        message({
          id: 'msg_1',
          role: 'assistant',
          runId: 'run_1',
          text: JSON.stringify({ intent: '柔化', evidence: { summary: '柔化脸部叠层' } })
        }),
        message({
          id: 'msg_2',
          role: 'assistant',
          runId: 'run_2',
          text: JSON.stringify({ schemaVersion: 'live2d-board-prompt/1', prompt: '一二三四五' })
        })
      ],
      { intentKey: 'intent' }
    )

    expect(displays.map((display) => display.text)).toEqual(['柔化脸部叠层', '角色板提示词已生成（5 字）。'])
  })

  it('dedupes by message id and keeps only the final assistant per run', () => {
    const displays = agentMessageDisplays(
      [
        message({ id: 'msg_1', text: 'intent=让脸更柔和' }),
        message({ id: 'msg_2', role: 'assistant', text: '{"evidence":{"summary":"柔化脸部叠层"}}' }),
        message({ id: 'msg_1', text: 'intent=让脸更柔和' }),
        message({ id: 'msg_4', role: 'assistant', text: '{"evidence":{"summary":"柔化脸部叠层"}}' })
      ],
      { intentKey: 'intent' }
    )

    // 相同 id 的用户消息只出现一次；assistant 按 run 只留最后一条。
    expect(displays.map((display) => display.text)).toEqual(['让脸更柔和', '柔化脸部叠层'])
    expect(displays.map((display) => display.id)).toEqual(['msg_1', 'msg_4'])
  })

  it('keeps only the final assistant result from one run', () => {
    const displays = agentMessageDisplays(
      [
        message({ id: 'msg_user', text: 'intent=拆分前裙和后裙' }),
        message({ id: 'msg_tool_turn', role: 'assistant', text: '正在分析图层。' }),
        message({ id: 'msg_final', role: 'assistant', text: '已生成可审查的前后裙改动。' })
      ],
      { intentKey: 'intent' }
    )

    expect(displays.map((display) => display.text)).toEqual(['拆分前裙和后裙', '已生成可审查的前后裙改动。'])
  })

  it('inserts the missing user intent before the assistant result', () => {
    const displays = agentMessageDisplays(
      [message({ id: 'msg_final', role: 'assistant', text: '已生成可审查的改动。' })],
      { intentKey: 'intent', fallbackIntent: '把刘海改短一点' }
    )

    expect(displays).toEqual([
      { id: 'fallback:user', role: 'user', text: '把刘海改短一点' },
      { id: 'msg_final', role: 'assistant', text: '已生成可审查的改动。' }
    ])
  })

  it('does not describe an empty operation list as a layer change', () => {
    const displays = agentMessageDisplays(
      [message({ role: 'assistant', text: '{"intent":"拆分","operations":[]}' })],
      { intentKey: 'intent' }
    )

    expect(displays[0]?.text).toBe('没有可应用的改动。')
  })

  it('drops context-only messages without a readable intent or summary', () => {
    const displays = agentMessageDisplays(
      [
        message({ id: 'msg_1', text: 'intent=(none)' }),
        message({ id: 'msg_2', role: 'tool', text: '{"ok":true}', toolCallId: 'call_1' }),
        message({ id: 'msg_3', role: 'assistant', text: '' })
      ],
      { intentKey: 'intent' }
    )

    expect(displays).toEqual([])
  })

  it('extracts summaries from fenced JSON without leaking the raw object', () => {
    const displays = agentMessageDisplays(
      [
        message({
          role: 'assistant',
          text: '```json\n{"intent":"拆分","operations":[],"evidence":{"summary":"已把裙子拆成前后两层。"}}\n```'
        })
      ],
      { intentKey: 'intent' }
    )

    expect(displays).toEqual([{ id: 'msg_1', role: 'assistant', text: '已把裙子拆成前后两层。' }])
  })

  it('uses a stable sentence when a structured result has no summary', () => {
    const displays = agentMessageDisplays(
      [
        message({
          role: 'assistant',
          text: '{"intent":"拆分","operations":[{"type":"rename_layer","layerId":"l1","name":"face"}],"evidence":{"previewAssetIds":[]}}'
        })
      ],
      { intentKey: 'intent' }
    )

    expect(displays[0]?.text).toBe('已生成图层改动，请在下方审查。')
  })

  it('never renders a JSON-shaped message that failed to parse', () => {
    const displays = agentMessageDisplays(
      [message({ role: 'assistant', text: '{"intent":"拆分","operations":[{"type":"add_layer"' })],
      { intentKey: 'intent' }
    )

    expect(displays).toEqual([])
  })

  it('sanitizes plain assistant text before display', () => {
    const displays = agentMessageDisplays(
      [
        message({
          role: 'assistant',
          text: '已生成预览 https://example.com/asset/12345678901234567890123456789012'
        })
      ],
      { intentKey: 'intent' }
    )

    expect(displays[0]?.text).toBe('已生成预览 [url]')
  })

  it('uses a stable sentence for a fenced JSON array', () => {
    const displays = agentMessageDisplays([message({ role: 'assistant', text: '```json\n[1,2,3]\n```' })], {
      intentKey: 'intent'
    })

    expect(displays).toEqual([{ id: 'msg_1', role: 'assistant', text: '已返回结果。' }])
  })

  it('uses a stable sentence for a JSON array embedded in prose', () => {
    const displays = agentMessageDisplays([message({ role: 'assistant', text: '结果如下：[1,2,3]' })], {
      intentKey: 'intent'
    })

    expect(displays[0]?.text).toBe('已返回结果。')
  })

  it('drops truncated fenced JSON after prose', () => {
    const displays = agentMessageDisplays(
      [message({ role: 'assistant', text: '结果如下：```json\n{"summary"' })],
      { intentKey: 'intent' }
    )

    expect(displays).toEqual([])
  })

  it('treats explicit null binder evidence as a layer result', () => {
    const displays = agentMessageDisplays(
      [
        message({
          role: 'assistant',
          text: '{"intent":"绑定","operations":[{"type":"rename_layer","layerId":"l1","name":"face"}],"evidence":{"binderEvidence":null}}'
        })
      ],
      { intentKey: 'intent' }
    )

    expect(displays[0]?.text).toBe('已生成图层改动，请在下方审查。')
  })

  it('keeps distinct messages that sanitize to the same text', () => {
    const displays = agentMessageDisplays(
      [
        message({
          id: 'msg_1',
          role: 'assistant',
          runId: 'run_1',
          text: '已生成预览 https://example.com/one'
        }),
        message({
          id: 'msg_2',
          role: 'assistant',
          runId: 'run_2',
          text: '已生成预览 https://example.com/two'
        })
      ],
      { intentKey: 'intent' }
    )

    expect(displays.map((display) => display.id)).toEqual(['msg_1', 'msg_2'])
    expect(displays.map((display) => display.text)).toEqual(['已生成预览 [url]', '已生成预览 [url]'])
  })
})

describe('projectAgentMessages', () => {
  it('takes the active run answer out of the thread for the run panel', () => {
    const projection = projectAgentMessages(
      [
        message({ id: 'msg_user_1', text: 'intent=柔化脸部' }),
        message({
          id: 'msg_final_1',
          role: 'assistant',
          runId: 'run_1',
          text: '{"evidence":{"summary":"柔化脸部叠层"}}'
        }),
        message({ id: 'msg_user_2', runId: 'run_2', text: 'intent=调整眼睛' }),
        message({
          id: 'msg_final_2',
          role: 'assistant',
          runId: 'run_2',
          text: '{"evidence":{"summary":"收紧眼睑"}}'
        })
      ],
      { intentKey: 'intent', answerRunId: 'run_2' }
    )

    expect(projection.answer).toBe('收紧眼睑')
    expect(projection.displays.map((display) => display.id)).toEqual([
      'msg_user_1',
      'msg_final_1',
      'msg_user_2'
    ])
  })

  it('keeps every displayed answer in the thread without an answer run', () => {
    const projection = projectAgentMessages(
      [
        message({ id: 'msg_user', text: 'intent=柔化脸部' }),
        message({
          id: 'msg_final',
          role: 'assistant',
          runId: 'run_1',
          text: '{"evidence":{"summary":"柔化脸部叠层"}}'
        })
      ],
      { intentKey: 'intent' }
    )

    expect(projection.answer).toBeNull()
    expect(projection.displays.map((display) => display.id)).toEqual(['msg_user', 'msg_final'])
  })
})

function petContext(text: string): string {
  return [
    '## persona',
    '你是紫苑。',
    '## runtime-actions',
    'Reply in Simplified Chinese.',
    '## user-message',
    text,
    '## output-contract',
    'Return exactly one JSON object.'
  ].join('\n\n')
}

describe('dialogueMessageDisplays', () => {
  it('renders user input and assistant reply text from the message contract', () => {
    const displays = dialogueMessageDisplays([
      message({ id: 'msg_user', role: 'user', text: petContext('今天的工作还剩什么？') }),
      message({
        id: 'msg_assistant',
        role: 'assistant',
        text: '{"kind":"message","text":"还剩两篇文档要整理。"}'
      })
    ])

    expect(displays).toEqual([
      { id: 'msg_user', renderKey: 'input:run_1', role: 'user', text: '今天的工作还剩什么？' },
      { id: 'msg_assistant', role: 'assistant', text: '还剩两篇文档要整理。' }
    ])
  })

  it('never renders the task-result fallback for unknown structured output', () => {
    const displays = dialogueMessageDisplays([
      message({ role: 'assistant', text: '{"intent":"拆分","operations":[]}' }),
      message({ role: 'assistant', text: '[]' })
    ])

    expect(displays).toEqual([])
  })

  it('drops repair prompts and context-only messages without user input', () => {
    const displays = dialogueMessageDisplays([
      message({
        id: 'msg_repair',
        role: 'user',
        source: 'repair',
        text: 'Your previous response did not satisfy the required output contract.'
      }),
      message({
        id: 'msg_context',
        role: 'user',
        text: '## persona\n你是紫苑。\n\n## runtime-time\ntime=now'
      })
    ])

    expect(displays).toEqual([])
  })
})

describe('dialogueMessageDisplays run grouping', () => {
  it('dedupes by message id and keeps only the final assistant reply per run', () => {
    const displays = dialogueMessageDisplays([
      message({ id: 'msg_user_1', text: petContext('你好') }),
      message({
        id: 'msg_invalid',
        role: 'assistant',
        text: '{"kind":"message","text":',
        runId: 'run_1'
      }),
      message({
        id: 'msg_user_2',
        text: petContext('你好'),
        runId: 'run_1'
      }),
      message({
        id: 'msg_final',
        role: 'assistant',
        runId: 'run_1',
        text: '{"kind":"message","text":"你好呀。"}'
      })
    ])

    // 不同 id 的用户消息都保留（不再按正文误吞）；assistant 按 run 只留最后一条。
    expect(displays.map((display) => display.id)).toEqual(['msg_user_1', 'msg_user_2', 'msg_final'])
    expect(displays.map((display) => display.text)).toEqual(['你好', '你好', '你好呀。'])
  })

  it('sanitizes dialogue text before display', () => {
    const displays = dialogueMessageDisplays([
      message({
        role: 'assistant',
        text: '{"kind":"message","text":"见 https://example.com/asset/12345678901234567890123456789012"}'
      })
    ])

    expect(displays[0]?.text).toBe('见 [url]')
  })
})

describe('message display guards', () => {
  it('shows plain user input text without task markers', () => {
    const displays = agentMessageDisplays([message({ text: '让脸更柔和' })], { intentKey: 'intent' })

    expect(displays).toEqual([{ id: 'msg_1', renderKey: 'input:run_1', role: 'user', text: '让脸更柔和' }])
  })

  it('keeps long user input and assistant summaries untruncated', () => {
    const longIntent = '需要细化的漫长意图描述'.repeat(80)
    const longSummary = '已经完成的长篇改动说明'.repeat(80)
    const displays = agentMessageDisplays(
      [
        message({ id: 'msg_user', text: longIntent }),
        message({
          id: 'msg_assistant',
          role: 'assistant',
          text: JSON.stringify({ intent: '拆分', evidence: { summary: longSummary } })
        })
      ],
      { intentKey: 'intent' }
    )

    expect(displays.map((display) => display.text)).toEqual([longIntent, longSummary])
  })

  it('ignores internal runtime user sources', () => {
    const displays = agentMessageDisplays(
      [
        message({ id: 'msg_tool', source: 'tool', text: '## task\nintent=工具追加上下文' }),
        message({ id: 'msg_inject', source: 'inject', text: '内部注入' }),
        message({ id: 'msg_repair', source: 'repair', text: '## task\nintent=修复提示' })
      ],
      { intentKey: 'intent' }
    )

    expect(displays).toEqual([])
  })

  it('ignores non-user runtime sources in dialogue mode', () => {
    const displays = dialogueMessageDisplays([
      message({ id: 'msg_tool', source: 'tool', text: '工具追加上下文' }),
      message({ id: 'msg_inject', source: 'inject', text: '补充上下文' }),
      message({ id: 'msg_repair', source: 'repair', text: '修复提示' })
    ])

    expect(displays).toEqual([])
  })
})

it('preserves multiline user input through the local message and task context handoff', () => {
  const text = '## 调整眼睛\n闭眼保留睫毛\n\n张嘴保留嘴唇'
  const local = agentMessageDisplays([message({ id: 'local-input:run_1', text })], { intentKey: 'intent' })
  const persisted = agentMessageDisplays(
    [message({ text: `## task\nintent=${text}\ndocumentId=doc_1 kind=layers\n\n## layers\nlayer=face` })],
    { intentKey: 'intent' }
  )
  expect(local[0]?.text).toBe(text)
  expect(persisted[0]?.text).toBe(text)
  expect(local[0]?.renderKey).toBe(persisted[0]?.renderKey)
})
