import { describe, expect, it } from 'vitest'
import { customToolManifestSchema } from '../custom-tool'

const valid = {
  schemaVersion: 'custom-tool/1',
  id: 'project-summary',
  version: '1.0.0',
  name: '项目摘要',
  description: '读取项目摘要',
  inputSchema: {
    type: 'object',
    properties: { projectId: { type: 'string' } },
    required: ['projectId'],
    additionalProperties: false
  },
  execution: {
    kind: 'http',
    method: 'POST',
    url: 'https://example.com/tools/project-summary',
    headers: { Authorization: 'secret:sec_project_token' },
    timeoutMs: 30_000
  },
  sideEffect: 'read',
  approval: 'policy'
} as const

describe('custom tool manifest', () => {
  it('accepts a strict declarative HTTP manifest', () => {
    expect(customToolManifestSchema.parse(valid)).toEqual(valid)
  })

  it('rejects invalid ids and versions', () => {
    expect(customToolManifestSchema.safeParse({ ...valid, id: 'Bad ID' }).success).toBe(false)
    expect(customToolManifestSchema.safeParse({ ...valid, version: 'latest' }).success).toBe(false)
  })

  it('rejects non-HTTP execution', () => {
    expect(
      customToolManifestSchema.safeParse({
        ...valid,
        execution: { ...valid.execution, kind: 'shell' }
      }).success
    ).toBe(false)
  })

  it('rejects raw header secrets', () => {
    expect(
      customToolManifestSchema.safeParse({
        ...valid,
        execution: { ...valid.execution, headers: { Authorization: 'Bearer raw-secret' } }
      }).success
    ).toBe(false)
  })

  it('requires an object input schema and a bounded timeout', () => {
    expect(customToolManifestSchema.safeParse({ ...valid, inputSchema: { type: 'string' } }).success).toBe(
      false
    )
    expect(
      customToolManifestSchema.safeParse({
        ...valid,
        execution: { ...valid.execution, timeoutMs: 600_001 }
      }).success
    ).toBe(false)
  })

  it('rejects extra execution fields and remote scripts', () => {
    expect(
      customToolManifestSchema.safeParse({
        ...valid,
        execution: { ...valid.execution, script: 'return 1' }
      }).success
    ).toBe(false)
  })
})
