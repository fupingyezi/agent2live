import { it, expect } from 'vitest'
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
