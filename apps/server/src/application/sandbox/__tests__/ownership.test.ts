import { expect, it } from 'vitest'
import * as runtime from '@agent2live/agent-runtime'
import { getAllBaseTools, getHostToolIds } from '../../tools/base'

it('keeps script-specific tools and schemas out of the generic agent runtime public API', () => {
  expect(Object.keys(runtime)).not.toEqual(expect.arrayContaining(['createSandboxTools']))
  expect(runtime).not.toHaveProperty('sandboxManifestSchema')
  expect(runtime).not.toHaveProperty('SANDBOX_EXECUTE_TOOL_ID')
  const tools = getAllBaseTools({
    availability: async () => ({ available: false, backend: 'test', profileVersion: 'test' }),
    run: async () => {
      throw new Error('not executed')
    }
  })
  expect(tools.map((tool) => tool.id)).toEqual(
    expect.arrayContaining(['sandbox.append_script', 'sandbox.execute_script'])
  )
})

it('rejects duplicate base tool handles before catalog validation or execution', () => {
  const tools = getAllBaseTools({
    availability: async () => ({ available: false, backend: 'test', profileVersion: 'test' }),
    run: async () => {
      throw new Error('not executed')
    }
  })
  expect(() => getHostToolIds([...tools, tools[0]!])).toThrow(/duplicate agent tool id/)
})
