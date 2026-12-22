import { describe, expect, it } from 'vitest'
import { buildHookSignal } from '../signal'
import type { HookFields } from '../fields'

const base = {
  installationId: 'ins_1',
  deliveryId: 'delivery-0001',
  observedAt: 1000
}

function claude(fields: HookFields) {
  return buildHookSignal({ ...base, source: 'claude', fields })
}

function codex(fields: HookFields) {
  return buildHookSignal({ ...base, source: 'codex', fields })
}

describe('buildHookSignal Claude mapping', () => {
  it('maps submit, tool and stop events with prompt_id as turn key', () => {
    expect(
      claude({
        session_id: 'session-1',
        prompt_id: 'prompt-1',
        cwd: '/Users/dev/agent2live',
        hook_event_name: 'UserPromptSubmit'
      })
    ).toEqual({
      version: 2,
      source: 'claude',
      installationId: 'ins_1',
      deliveryId: 'delivery-0001',
      sessionKey: 'session-1',
      turnKey: 'prompt-1',
      kind: 'submit',
      observedAt: 1000,
      projectLabel: 'agent2live',
      activity: null
    })
    expect(
      claude({
        session_id: 'session-1',
        prompt_id: 'prompt-1',
        cwd: '/Users/dev/agent2live',
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_use_id: 'call_1'
      })
    ).toMatchObject({ kind: 'toolStart', activity: 'edit', toolUseKey: 'call_1', turnKey: 'prompt-1' })
    expect(
      claude({
        session_id: 'session-1',
        prompt_id: 'prompt-1',
        cwd: '/w',
        hook_event_name: 'Stop'
      })
    ).toMatchObject({ kind: 'stop' })
    expect(
      claude({
        session_id: 'session-1',
        prompt_id: 'prompt-1',
        cwd: '/w',
        hook_event_name: 'SessionEnd'
      })
    ).toMatchObject({ kind: 'sessionEnd' })
  })

  it('maps permission prompt notifications and ignores unregistered events', () => {
    expect(
      claude({
        session_id: 'session-1',
        cwd: '/w',
        hook_event_name: 'Notification',
        notification_type: 'permission_prompt'
      })
    ).toMatchObject({ kind: 'wait', activity: null })
    expect(
      claude({
        session_id: 'session-1',
        cwd: '/w',
        hook_event_name: 'Notification',
        notification_type: 'idle_prompt'
      })
    ).toBeNull()
    for (const eventName of ['SubagentStop', 'SessionStart', 'PreCompact']) {
      expect(claude({ session_id: 'session-1', cwd: '/w', hook_event_name: eventName })).toBeNull()
    }
  })
})

describe('buildHookSignal Codex mapping', () => {
  it('maps verified Codex events using turn_id and ignores unverified ones', () => {
    expect(
      codex({
        session_id: 'thread-1',
        turn_id: 'turn-1',
        cwd: '/private/tmp/demo',
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_use_id: 'call_codex_1'
      })
    ).toMatchObject({
      source: 'codex',
      sessionKey: 'thread-1',
      turnKey: 'turn-1',
      kind: 'toolStart',
      activity: 'run',
      toolUseKey: 'call_codex_1',
      projectLabel: 'demo'
    })
    expect(
      codex({
        session_id: 'thread-1',
        turn_id: 'turn-1',
        cwd: '/w',
        hook_event_name: 'Stop'
      })
    ).toMatchObject({ kind: 'stop', turnKey: 'turn-1' })
    for (const eventName of ['PermissionRequest', 'Interrupt', 'SubagentStop', 'SessionStart']) {
      expect(codex({ session_id: 'thread-1', cwd: '/w', hook_event_name: eventName })).toBeNull()
    }
  })
})

describe('buildHookSignal identifiers and labels', () => {
  it('drops signals without a session id and hashes unsafe identifiers', () => {
    expect(claude({ cwd: '/w', hook_event_name: 'Stop' })).toBeNull()
    const hashed = claude({
      session_id: 'session with spaces',
      prompt_id: 'p'.repeat(300),
      cwd: '/w',
      hook_event_name: 'Stop'
    })
    expect(hashed?.sessionKey).toMatch(/^h_[0-9a-f]{64}$/)
    expect(hashed?.turnKey).toMatch(/^h_[0-9a-f]{64}$/)
  })

  it('sanitizes project labels and derives activities from tool names', () => {
    const label = (cwd: string | undefined) =>
      claude({
        session_id: 's',
        ...(cwd === undefined ? {} : { cwd }),
        hook_event_name: 'UserPromptSubmit'
      })?.projectLabel
    expect(label('/Users/dev/my project')).toBe('my project')
    expect(label('C:\\Users\\dev\\repo\\')).toBe('repo')
    expect(label(undefined)).toBe('unknown')
    expect(label('/tmp/\u0000bad\u0007name')).toBe('badname')
    expect(label('/' + 'x'.repeat(300))).toHaveLength(200)
    const activity = (toolName?: string) =>
      claude({
        session_id: 's',
        prompt_id: 'p',
        cwd: '/w',
        hook_event_name: 'PostToolUse',
        ...(toolName === undefined ? {} : { tool_name: toolName })
      })?.activity
    expect(activity('Grep')).toBe('search')
    expect(activity('apply_patch')).toBe('edit')
    expect(activity('exec_command')).toBe('run')
    expect(activity('CustomTool')).toBe('other')
    expect(activity(undefined)).toBe('other')
  })
})
