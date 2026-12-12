import { describe, expect, it } from 'vitest'
import { agentOperationDtoSchema } from '../operation'

const operation = {
  id: 'call_1',
  runId: 'run_1',
  turnIndex: 0,
  stepIndex: 2,
  parentOperationId: null,
  kind: 'execute',
  status: 'running',
  title: 'script.ts',
  subtitle: null,
  content: [
    {
      type: 'code',
      filename: 'script.ts',
      language: 'typescript',
      text: null,
      showSource: false
    }
  ],
  locations: [],
  revision: 2,
  startedAt: 10,
  endedAt: null,
  errorCode: null
}

describe('agentOperationDtoSchema', () => {
  it('parses typed operation content at the wire boundary', () => {
    const parsed = agentOperationDtoSchema.parse(operation)

    expect(parsed).toMatchObject({
      id: 'call_1',
      stepIndex: 2,
      content: [{ type: 'code', filename: 'script.ts' }]
    })
  })

  it('rejects unknown content and status values', () => {
    expect(() =>
      agentOperationDtoSchema.parse({
        ...operation,
        status: 'working',
        content: [{ type: 'html', text: '<img>' }]
      })
    ).toThrow()
  })
})
