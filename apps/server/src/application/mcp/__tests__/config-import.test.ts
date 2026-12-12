import { describe, expect, it } from 'vitest'
import { normalizeMcpImport } from '../config-import'

describe('normalizeMcpImport', () => {
  it('normalizes mcpServers with stdio, streamable HTTP, and SSE transports', () => {
    const result = normalizeMcpImport({
      mcpServers: {
        filesystem: {
          command: 'node',
          args: ['server.js'],
          env: { TOKEN: 'secret' }
        },
        'Remote Tools': {
          type: 'streamable-http',
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer secret' }
        },
        legacy: {
          type: 'sse',
          url: 'http://127.0.0.1:4312/sse'
        }
      }
    })

    expect(result.issues).toEqual([])
    expect(result.candidates).toEqual([
      expect.objectContaining({
        suggestedId: 'filesystem',
        name: 'filesystem',
        transport: 'stdio',
        config: {
          id: 'filesystem',
          transport: 'stdio',
          command: 'node',
          args: ['server.js'],
          env: { TOKEN: 'secret' }
        }
      }),
      expect.objectContaining({
        suggestedId: 'remote-tools',
        name: 'Remote Tools',
        transport: 'http',
        config: {
          id: 'remote-tools',
          transport: 'http',
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer secret' }
        }
      }),
      expect.objectContaining({
        suggestedId: 'legacy',
        name: 'legacy',
        transport: 'sse',
        config: {
          id: 'legacy',
          transport: 'sse',
          url: 'http://127.0.0.1:4312/sse',
          headers: {}
        }
      })
    ])
  })

  it('accepts servers objects, single objects, arrays, and explicit ids', () => {
    expect(
      normalizeMcpImport({
        servers: {
          figma: { command: 'figma-mcp' }
        }
      }).candidates[0]?.suggestedId
    ).toBe('figma')
    expect(
      normalizeMcpImport({ name: 'Figma Remote', url: 'https://example.com/mcp' }).candidates[0]
    ).toMatchObject({ suggestedId: 'figma-remote', transport: 'http' })
    expect(
      normalizeMcpImport([
        { id: 'one', url: 'https://one.example/mcp' },
        { id: 'two', command: 'two-mcp' }
      ]).candidates.map((candidate) => candidate.suggestedId)
    ).toEqual(['one', 'two'])
  })

  it('reports duplicates and invalid transports without discarding valid candidates', () => {
    const result = normalizeMcpImport([
      { id: 'same', command: 'one' },
      { id: 'same', command: 'two' },
      { id: 'bad', type: 'websocket', url: 'https://bad.example/mcp' },
      { id: 'good', url: 'https://good.example/mcp' }
    ])

    expect(result.candidates.map((candidate) => candidate.suggestedId)).toEqual(['same', 'good'])
    expect(result.issues).toEqual([
      expect.objectContaining({ path: '1.id', code: 'duplicate_id' }),
      expect.objectContaining({ path: '2.type', code: 'unsupported_transport' })
    ])
  })

  it('rejects malformed top-level JSON shapes', () => {
    expect(() => normalizeMcpImport('not json')).toThrow('MCP_IMPORT_INVALID')
    expect(() => normalizeMcpImport({ mcpServers: [] })).toThrow('MCP_IMPORT_INVALID')
  })
})
