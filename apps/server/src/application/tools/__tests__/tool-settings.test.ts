import { it, expect, vi } from 'vitest'
import { toolSettingSchema } from '@agent2live/contracts'
import { createTestDatabase } from '../../../../tests/helpers/app'
import { FileGrantService } from '../../../platform/services/file-grants'
import { createToolSettings } from '../tool-settings'

it('limits opt-in tools to their assistant and rechecks policy after discovery', async () => {
  const { db } = createTestDatabase()
  try {
    let deny = false
    const settings = createToolSettings({
      db,
      files: new FileGrantService(),
      web: { available: () => true, boundModelName: () => 'mcp.search.query@1' },
      sandbox: { availability: async () => ({ available: true }) },
      permission: () => (deny ? 'deny' : 'ask')
    })
    const run = { definitionId: 'pet.direct_chat', scope: { kind: 'pet', id: 'pet_a' }, sessionId: 's' }
    const visible = await settings.filter(run)
    expect(visible('web.search')).toBe(false)
    expect(visible('mcp.search.query@1')).toBe(false)
    expect(visible('files.list')).toBe(false)
    expect(visible('sandbox.execute_script')).toBe(false)
    expect(visible('task.create')).toBe(true)
    const patch = { assistant: 'pet.direct_chat', feature: 'web', enabled: true, version: 0 } as const
    settings.update(patch)
    expect(() => settings.update(patch)).toThrow('ROW_VERSION_CONFLICT')
    expect(visible('web.search')).toBe(true)
    expect((await settings.filter({ ...run, definitionId: 'agent.debug.chat' }))('web.search')).toBe(false)
    deny = true
    expect(visible('web.fetch')).toBe(false)
    deny = false
    settings.update({ ...patch, enabled: false, version: 1 })
    expect(visible('web.search')).toBe(false)
  } finally {
    db.close()
  }
})

it('applies capability policy and resource prerequisites without assistant switches', async () => {
  const { db } = createTestDatabase()
  try {
    let deny = false
    let available = true
    const settings = createToolSettings({
      db,
      files: new FileGrantService(),
      web: { available: () => available, boundModelName: () => null },
      sandbox: { availability: async () => ({ available: true }) },
      permission: () => (deny ? 'deny' : 'ask')
    })
    const run = {
      definitionId: 'live2d.preparation.board_prompt',
      scope: { kind: 'live2dDocument', id: 'doc_a' },
      sessionId: 's'
    }
    const visible = await settings.filter(run)
    expect(visible('web.search')).toBe(true)
    expect(visible('web.fetch')).toBe(true)
    expect(visible('files.read')).toBe(false)
    available = false
    expect(visible('web.search')).toBe(false)
    available = true
    deny = true
    expect(visible('web.search')).toBe(false)
  } finally {
    db.close()
  }
})

it('probes script and command sandbox independently and never exposes Bash outside debug chat', async () => {
  const { db } = createTestDatabase()
  try {
    let scriptReady = false
    let bashReady = true
    const settings = createToolSettings({
      db,
      files: new FileGrantService(),
      web: { available: () => true, boundModelName: () => null },
      sandbox: { availability: async () => ({ available: scriptReady }) },
      bash: { availability: async () => ({ available: bashReady }) },
      permission: () => 'ask'
    })
    const run = { definitionId: 'agent.debug.chat', scope: { kind: 'debug', id: 'debug_a' }, sessionId: 's' }
    expect((await settings.filter(run))('bash.exec')).toBe(false)
    settings.update({ assistant: 'agent.debug.chat', feature: 'bash', enabled: true, version: 0 })
    const visible = await settings.filter(run)
    expect(visible('bash.exec')).toBe(true)
    expect(visible('sandbox.execute_script')).toBe(false)
    for (const definitionId of [
      'pet.direct_chat',
      'artwork.prompt.suggestion',
      'live2d.layers.optimize',
      'live2d.preparation.board_prompt'
    ]) {
      expect((await settings.filter({ ...run, definitionId }))('bash.exec')).toBe(false)
    }
    bashReady = false
    scriptReady = true
    settings.update({ assistant: 'agent.debug.chat', feature: 'sandbox', enabled: true, version: 0 })
    expect((await settings.filter(run))('bash.exec')).toBe(false)
    expect((await settings.filter(run))('sandbox.execute_script')).toBe(true)
    expect(
      (
        await settings.filter({ ...run, definitionId: 'live2d.preparation.board_prompt' }, [
          'sandbox.execute_script'
        ])
      )('sandbox.execute_script')
    ).toBe(true)
  } finally {
    db.close()
  }
})

it('keeps transport validation independent of assistant policy and rejects unsupported combinations in the service', () => {
  const { db } = createTestDatabase()
  try {
    const settings = createToolSettings({
      db,
      files: new FileGrantService(),
      web: { available: () => true, boundModelName: () => null },
      sandbox: { availability: async () => ({ available: true }) },
      permission: () => 'ask'
    })
    const shape = {
      assistant: 'artwork.prompt.suggestion',
      feature: 'bash',
      enabled: true,
      version: 0
    } as const
    expect(toolSettingSchema.safeParse(shape).success).toBe(true)
    expect(() => settings.update(shape)).toThrow('REQUEST_INVALID')
    expect(db.prepare('select count(*) as count from agent_tool_settings').get()).toEqual({ count: 0 })
  } finally {
    db.close()
  }
})

it('does not probe a script sandbox for a workflow whose definition never selects scripts', async () => {
  const { db } = createTestDatabase()
  try {
    const availability = vi.fn(async () => ({ available: true }))
    const settings = createToolSettings({
      db,
      files: new FileGrantService(),
      web: { available: () => true, boundModelName: () => null },
      sandbox: { availability },
      permission: () => 'ask'
    })
    const run = {
      definitionId: 'artwork.image.generate',
      scope: { kind: 'artProject', id: 'art' },
      sessionId: 's'
    }
    const visible = await settings.filter(run)
    expect(availability).not.toHaveBeenCalled()
    expect(visible('sandbox.execute_script')).toBe(false)
  } finally {
    db.close()
  }
})
