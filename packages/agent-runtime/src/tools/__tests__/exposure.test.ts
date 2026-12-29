import { staticToolUI } from '../../operations/presentation'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { hashCanonical } from '@agent2live/contracts'
import { defineTool, toolSpecOf } from '../definition'
import { createToolRegistry } from '../registry'
import { createToolExposure } from '../exposure'

function extension(id: string, description = 'Small extension') {
  return defineTool({
    id,
    ui: staticToolUI('other', `工具 · ${id}`),
    version: '1',
    description,
    exposure: 'deferred',
    inputSchema: z.object({}),
    outputSchema: z.object({}),
    sideEffect: 'none',
    approval: 'never',
    timeoutMs: 1000,
    maxOutputBytes: 1024,
    concurrency: 'safe',
    execute: async () => ({})
  })
}

describe('frozen tool exposure', () => {
  it('does not add newly installed tools or silently accept same-version schema changes after resume', () => {
    const oldRegistry = createToolRegistry()
    oldRegistry.register(extension('custom.old'))
    oldRegistry.register(extension('custom.changed'))
    const old = createToolExposure(oldRegistry, ['custom.old', 'custom.changed'])
    const registry = createToolRegistry()
    registry.register(extension('custom.old'))
    registry.register(extension('custom.changed', 'Changed description with the same version'))
    registry.register(extension('custom.new'))
    const exposure = createToolExposure(registry, ['custom.old', 'custom.changed', 'custom.new'], {
      catalog: old.catalog,
      selected: []
    })
    expect(exposure.select(10_000).map((tool) => tool.name)).toEqual(['custom.old'])
  })

  it('excludes a disabled deferred extension from search results', async () => {
    let enabled = true
    const registry = createToolRegistry([], { isEnabled: (id) => id !== 'custom.big' || enabled })
    registry.register(extension('custom.big', 'x'.repeat(20_000)))
    const exposure = createToolExposure(registry, ['custom.big'])
    const tools = exposure.select(1000)
    expect(tools.map((tool) => tool.name)).toEqual(['agent.tool_search'])
    enabled = false
    const prepared = registry.prepare({
      toolId: 'agent.tool_search',
      version: '1.0.0',
      argumentsJson: '{"query":"custom.big"}',
      allowedTools: ['agent.tool_search']
    })
    if (!prepared.ok) throw new Error(prepared.code)
    const result = await registry.executePrepared(prepared.call, {
      runId: 'run',
      callId: 'search',
      signal: new AbortController().signal,
      clock: { now: () => 1 },
      budget: { remainingContextTokens: 1000 },
      snapshot: null
    })
    expect(result).toMatchObject({ ok: true, output: { matches: [], unavailable: [] } })
    expect(exposure.catalog[0]?.schemaHash).toBe(hashCanonical(toolSpecOf(registry.resolve('custom.big')!)))
  })
})
