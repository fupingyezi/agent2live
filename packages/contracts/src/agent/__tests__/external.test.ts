import { describe, expect, it } from 'vitest'
import { ERROR_REGISTRY, buildProblem } from '../../system/errors'
import { MCP_TOOL_NAME, externalRunSummarySchema, mcpSourceIdSchema, toolSourceDtoSchema } from '../external'
import { ID_PREFIXES, isId, newId } from '../../system/ids'

const sha256 = 'b'.repeat(64)

const toolSource = {
  id: 'figma-designer',
  kind: 'mcp-stdio',
  status: 'healthy',
  toolCount: 4,
  createdAt: 1_760_000_000_000
}

const externalRun = {
  externalRunId: 'xrun_01J0000000000000000000000',
  status: 'completed',
  outputHash: sha256,
  costUsd: 0.12,
  durationMs: 4_200
}

const baseProblem = {
  requestId: 'req_01J0000000000000000000000',
  traceId: 'trc_01J0000000000000000000000',
  supportId: 'req_01J0000000000000000000000',
  instance: '/api/v1/tool-sources'
}

describe('MCP tool naming', () => {
  it('accepts schema-major suffixed mcp tool names', () => {
    expect('mcp.figma-designer.export_psd@1').toMatch(MCP_TOOL_NAME)
    expect('mcp.ab.c@0').toMatch(MCP_TOOL_NAME)
    expect('mcp.ab.AZ_tool-2@42').toMatch(MCP_TOOL_NAME)
    expect(`mcp.${'a'.repeat(32)}.T${'x'.repeat(63)}@7`).toMatch(MCP_TOOL_NAME)
  })

  it('rejects malformed source, tool and schema major segments', () => {
    for (const name of [
      'mcp.Figma.export@1',
      'mcp.fig.export@x',
      'mcp.fig.export',
      'mcp.fig@1',
      'mcp.a.export@1',
      'mcp.-fig.export@1',
      'mcp.fig.1export@1',
      'mcp.fig._export@1',
      'mcp.fig.-export@1',
      'mcp.fig.ex port@1',
      'mcp.fig.export@1.0',
      'mcp.fig.export@',
      'mcp.fig.export@@1',
      'x mcp.fig.export@1',
      'MCP.fig.export@1',
      'mcp_fig.export@1'
    ]) {
      expect(name).not.toMatch(MCP_TOOL_NAME)
    }
  })

  it('bounds the source and tool segment lengths', () => {
    expect(`mcp.${'a'.repeat(33)}.x@1`).not.toMatch(MCP_TOOL_NAME)
    expect(`mcp.src.${'a'.repeat(65)}@1`).not.toMatch(MCP_TOOL_NAME)
    expect(`mcp.src.1${'a'.repeat(64)}@1`).not.toMatch(MCP_TOOL_NAME)
  })
})

describe('mcpSourceIdSchema', () => {
  it('accepts lowercase short identifiers', () => {
    expect(mcpSourceIdSchema.parse('figma-designer')).toBe('figma-designer')
    expect(mcpSourceIdSchema.parse('ab')).toBe('ab')
    expect(mcpSourceIdSchema.parse('a'.repeat(32))).toBe('a'.repeat(32))
  })

  it('rejects uppercase, leading digits, separators and overlong ids', () => {
    for (const id of ['Figma', 'a', '1fig', 'fig_ma', 'fig.ma', 'fig ma', 'a'.repeat(33), '']) {
      expect(() => mcpSourceIdSchema.parse(id)).toThrow()
    }
  })
})

describe('toolSourceDtoSchema', () => {
  it('accepts a healthy mcp stdio source', () => {
    expect(toolSourceDtoSchema.parse(toolSource)).toEqual(toolSource)
  })

  it('accepts an unavailable source with no tools', () => {
    const unavailable = { ...toolSource, status: 'unavailable', toolCount: 0 }
    expect(toolSourceDtoSchema.parse(unavailable)).toEqual(unavailable)
  })

  it('rejects unknown fields, unsupported kinds and unknown statuses', () => {
    expect(() => toolSourceDtoSchema.parse({ ...toolSource, command: 'npx' })).toThrow()
    expect(() => toolSourceDtoSchema.parse({ ...toolSource, kind: 'mcp-http' })).toThrow()
    expect(() => toolSourceDtoSchema.parse({ ...toolSource, status: 'degraded' })).toThrow()
  })

  it('rejects invalid ids, counts and timestamps', () => {
    expect(() => toolSourceDtoSchema.parse({ ...toolSource, id: '' })).toThrow()
    expect(() => toolSourceDtoSchema.parse({ ...toolSource, id: 'x'.repeat(33) })).toThrow()
    expect(() => toolSourceDtoSchema.parse({ ...toolSource, toolCount: -1 })).toThrow()
    expect(() => toolSourceDtoSchema.parse({ ...toolSource, toolCount: 1.5 })).toThrow()
    expect(() => toolSourceDtoSchema.parse({ ...toolSource, createdAt: -1 })).toThrow()
  })
})

describe('externalRunSummarySchema', () => {
  it('accepts a completed run with output hash and cost', () => {
    expect(externalRunSummarySchema.parse(externalRun)).toEqual(externalRun)
  })

  it('accepts unknown outcomes without hash or cost', () => {
    const unknown = {
      ...externalRun,
      status: 'unknown_outcome',
      outputHash: null,
      costUsd: null
    }
    expect(externalRunSummarySchema.parse(unknown)).toEqual(unknown)
  })

  it('rejects unknown fields and unsupported statuses', () => {
    expect(() => externalRunSummarySchema.parse({ ...externalRun, transcript: 'full' })).toThrow()
    expect(() => externalRunSummarySchema.parse({ ...externalRun, status: 'succeeded' })).toThrow()
  })

  it('rejects malformed hashes, costs, durations and run ids', () => {
    expect(() => externalRunSummarySchema.parse({ ...externalRun, outputHash: 'B'.repeat(64) })).toThrow()
    expect(() => externalRunSummarySchema.parse({ ...externalRun, outputHash: 'b'.repeat(63) })).toThrow()
    expect(() => externalRunSummarySchema.parse({ ...externalRun, costUsd: '0.12' })).toThrow()
    expect(() => externalRunSummarySchema.parse({ ...externalRun, durationMs: -1 })).toThrow()
    expect(() => externalRunSummarySchema.parse({ ...externalRun, durationMs: 1.5 })).toThrow()
    expect(() => externalRunSummarySchema.parse({ ...externalRun, externalRunId: '' })).toThrow()
    expect(() => externalRunSummarySchema.parse({ ...externalRun, externalRunId: 'x'.repeat(129) })).toThrow()
  })
})

describe('external integration error codes', () => {
  it('treats tool source unavailability as a retryable dependency failure', () => {
    expect(ERROR_REGISTRY.TOOL_SOURCE_UNAVAILABLE).toMatchObject({
      code: 'TOOL_SOURCE_UNAVAILABLE',
      httpStatus: 503,
      category: 'dependency',
      retryable: true,
      severity: 'error',
      userAction: 'retry',
      messageKey: 'errors.toolSourceUnavailable'
    })
  })

  it('treats tool schema changes as a conflicting reapproval requirement', () => {
    expect(ERROR_REGISTRY.TOOL_SCHEMA_CHANGED).toMatchObject({
      code: 'TOOL_SCHEMA_CHANGED',
      httpStatus: 409,
      category: 'conflict',
      retryable: false,
      severity: 'warning',
      userAction: 'refresh_resource',
      messageKey: 'errors.toolSchemaChanged'
    })
  })

  it('treats pending or disabled tools as a non-retryable conflict', () => {
    expect(ERROR_REGISTRY.TOOL_DISABLED).toMatchObject({
      code: 'TOOL_DISABLED',
      httpStatus: 409,
      category: 'conflict',
      retryable: false,
      severity: 'warning',
      userAction: 'none',
      messageKey: 'errors.toolDisabled'
    })
    expect(() =>
      buildProblem({ ...baseProblem, code: 'TOOL_DISABLED', details: { sourceId: 'figma-designer' } })
    ).toThrow(/details/i)
  })

  it('treats unconfigured or unreachable external agents as a dependency failure', () => {
    expect(ERROR_REGISTRY.AGENT_EXTERNAL_UNAVAILABLE).toMatchObject({
      code: 'AGENT_EXTERNAL_UNAVAILABLE',
      httpStatus: 502,
      category: 'dependency',
      messageKey: 'errors.agentExternalUnavailable'
    })
  })

  it('whitelists identifying details for external integration errors', () => {
    const schemaChanged = buildProblem({
      ...baseProblem,
      code: 'TOOL_SCHEMA_CHANGED',
      details: {
        sourceId: 'figma-designer',
        toolName: 'export_psd',
        expectedSchemaHash: sha256,
        actualSchemaHash: sha256
      }
    })
    expect(schemaChanged.status).toBe(409)
    expect(schemaChanged.error.details.sourceId).toBe('figma-designer')

    const sourceDown = buildProblem({
      ...baseProblem,
      code: 'TOOL_SOURCE_UNAVAILABLE',
      details: { sourceId: 'figma-designer' }
    })
    expect(sourceDown.status).toBe(503)
    expect(sourceDown.retryable).toBe(true)

    const externalDown = buildProblem({
      ...baseProblem,
      code: 'AGENT_EXTERNAL_UNAVAILABLE',
      details: { externalAgentId: 'codex-runner' }
    })
    expect(externalDown.status).toBe(502)
    expect(externalDown.error.details.externalAgentId).toBe('codex-runner')
  })

  it('rejects details outside the registered whitelist', () => {
    expect(() =>
      buildProblem({ ...baseProblem, code: 'TOOL_SCHEMA_CHANGED', details: { prompt: 'leak' } })
    ).toThrow(/details/i)
    expect(() =>
      buildProblem({ ...baseProblem, code: 'TOOL_SCHEMA_CHANGED', details: { actualSchemaHash: 'zz' } })
    ).toThrow(/details/i)
    expect(() =>
      buildProblem({ ...baseProblem, code: 'TOOL_SOURCE_UNAVAILABLE', details: { sourceId: 1 } })
    ).toThrow(/details/i)
  })
})

describe('external entity ids', () => {
  it('uses the tsrc prefix for tool sources', () => {
    expect(ID_PREFIXES.toolSource).toBe('tsrc')
    expect(newId('toolSource')).toMatch(/^tsrc_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(isId('toolSource', newId('toolSource'))).toBe(true)
  })

  it('uses the xrun prefix for external runs', () => {
    expect(ID_PREFIXES.externalRun).toBe('xrun')
    expect(newId('externalRun')).toMatch(/^xrun_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(isId('externalRun', newId('externalRun'))).toBe(true)
  })

  it('does not cross-match agent run, tool source or external run ids', () => {
    expect(isId('agentRun', newId('externalRun'))).toBe(false)
    expect(isId('externalRun', newId('agentRun'))).toBe(false)
    expect(isId('toolSource', newId('agentRun'))).toBe(false)
    expect(isId('toolSource', newId('externalRun'))).toBe(false)
  })
})
