import { describe, expect, it } from 'vitest'
import { readHookFields } from '../fields'

async function* chunksOf(text: string, size: number): AsyncGenerator<Buffer> {
  const buffer = Buffer.from(text, 'utf8')
  for (let offset = 0; offset < buffer.length; offset += size) {
    yield buffer.subarray(offset, offset + size)
  }
}

describe('readHookFields', () => {
  it('extracts whitelisted top-level fields and skips nested payloads across chunk boundaries', async () => {
    const payload = {
      session_id: '8eea9077-ec47-4b2b-b2da-887d39d54e06',
      prompt_id: 'prompt_1',
      cwd: '/Users/dev/project',
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_use_id: 'call_00_x',
      tool_input: { file_path: '/tmp/a.txt', nested: [{ deep: '"quoted \\ value' }] },
      tool_response: { type: 'text', file: { content: 'x'.repeat(200_000) } },
      last_assistant_message: 'reply',
      stop_hook_active: false,
      duration_ms: 12
    }
    const fields = await readHookFields(chunksOf(JSON.stringify(payload), 5))
    expect(fields).toEqual({
      session_id: '8eea9077-ec47-4b2b-b2da-887d39d54e06',
      prompt_id: 'prompt_1',
      cwd: '/Users/dev/project',
      hook_event_name: 'PreToolUse',
      tool_name: 'Read',
      tool_use_id: 'call_00_x'
    })
  })

  it('decodes escapes inside collected strings without treating escaped quotes as terminators', async () => {
    const raw =
      '{"tool_name":"read\\"file","cwd":"/tmp/\\u4e2d\\u6587/项目\\n","session_id":"s1","hook_event_name":"PreToolUse"}'
    const fields = await readHookFields(chunksOf(raw, 3))
    expect(fields).toEqual({
      tool_name: 'read"file',
      cwd: '/tmp/中文/项目\n',
      session_id: 's1',
      hook_event_name: 'PreToolUse'
    })
  })
})

describe('readHookFields limits and edge cases', () => {
  it('drops oversized fields but keeps smaller siblings', async () => {
    const payload = {
      cwd: '/' + 'a'.repeat(5000),
      session_id: 'session_1',
      hook_event_name: 'Stop'
    }
    const fields = await readHookFields(chunksOf(JSON.stringify(payload), 64))
    expect(fields).toEqual({ session_id: 'session_1', hook_event_name: 'Stop' })
  })

  it('ignores non-string values for whitelisted keys and rejects malformed input', async () => {
    const payload = {
      session_id: 42,
      tool_name: { name: 'fake' },
      cwd: 'C:\\work\\demo',
      hook_event_name: 'Stop'
    }
    expect(await readHookFields(chunksOf(JSON.stringify(payload), 7))).toEqual({
      cwd: 'C:\\work\\demo',
      hook_event_name: 'Stop'
    })
    expect(await readHookFields(chunksOf('{"session_id":"s1"', 4))).toBeNull()
    expect(await readHookFields(chunksOf('[1,2,3]', 4))).toBeNull()
    expect(await readHookFields(chunksOf('{"session_id":"bad\\q"}', 4))).toBeNull()
  })

  it('handles arrays, nested objects and primitive values before later fields', async () => {
    const payload = {
      prompt: 'hello',
      nested: { a: [1, 2, { b: '}' }] },
      count: 3,
      enabled: true,
      nothing: null,
      session_id: 's_after',
      turn_id: 't_after',
      hook_event_name: 'UserPromptSubmit'
    }
    expect(await readHookFields(chunksOf(JSON.stringify(payload), 11))).toEqual({
      session_id: 's_after',
      turn_id: 't_after',
      hook_event_name: 'UserPromptSubmit'
    })
  })
})
