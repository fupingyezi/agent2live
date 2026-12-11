import { describe, expect, it } from 'vitest'
import {
  externalAgentDtoSchema,
  mcpServerDtoSchema,
  permissionPolicyDtoSchema,
  petExtensionItemSchema
} from './extensions'

const hash = 'a'.repeat(64)

const toolItem = {
  id: 'custom.project-summary',
  extensionKind: 'tool',
  source: 'custom',
  name: '项目摘要',
  description: '读取项目摘要',
  version: '1.0.0',
  contentHash: hash,
  status: 'ready',
  enabled: false,
  readOnly: false,
  rowVersion: 1,
  approval: 'policy'
} as const

const mcpItem = {
  id: 'filesystem',
  extensionKind: 'mcp',
  source: 'builtin',
  name: '文件系统',
  description: '访问授权工作区',
  transport: 'stdio',
  connectionStatus: 'connected',
  toolCount: 4,
  contentHash: hash,
  status: 'ready',
  enabled: true,
  readOnly: true,
  rowVersion: 1
} as const

describe('pet extension contracts', () => {
  it('accepts strict tool and MCP variants', () => {
    expect(petExtensionItemSchema.parse(toolItem)).toEqual(toolItem)
    expect(petExtensionItemSchema.parse(mcpItem)).toEqual(mcpItem)
  })

  it('rejects unconstrained metadata and workbench fields', () => {
    expect(
      petExtensionItemSchema.safeParse({ ...toolItem, metadata: { hiddenTool: true } }).success
    ).toBe(false)
    expect(petExtensionItemSchema.safeParse({ ...toolItem, stage: 'workbench' }).success).toBe(false)
  })

  it('requires built-in resources to be read-only and custom resources to be editable', () => {
    expect(petExtensionItemSchema.safeParse({ ...mcpItem, readOnly: false }).success).toBe(false)
    expect(petExtensionItemSchema.safeParse({ ...toolItem, readOnly: true }).success).toBe(false)
  })
})

describe('MCP server contract', () => {
  it('accepts the supported transports and statuses', () => {
    const parsed = mcpServerDtoSchema.parse({
      id: 'remote-tools',
      source: 'custom',
      name: '远程工具',
      transport: 'http',
      connectionStatus: 'needs_auth',
      toolCount: 2,
      contentHash: hash,
      enabled: false,
      readOnly: false,
      rowVersion: 3,
      createdAt: 1,
      updatedAt: 2
    })
    expect(parsed.transport).toBe('http')
  })

  it('rejects disabled as a connection status', () => {
    expect(
      mcpServerDtoSchema.safeParse({
        id: 'remote-tools',
        source: 'custom',
        name: '远程工具',
        transport: 'http',
        connectionStatus: 'disabled',
        toolCount: 2,
        contentHash: hash,
        enabled: false,
        readOnly: false,
        rowVersion: 3,
        createdAt: 1,
        updatedAt: 2
      }).success
    ).toBe(false)
  })
})

describe('external Agent contract', () => {
  const base = {
    id: 'xag_01J00000000000000000000000',
    source: 'external',
    app: 'claude',
    name: 'Claude Agent',
    version: '1.2.3',
    detectionStatus: 'detected',
    processStatus: 'running',
    connectionStatus: 'connected',
    controlChannels: ['monitor', 'query'],
    allowedWorkspaces: ['/workspace'],
    permissionOverrides: { commands: 'ask' },
    monitorEnabled: true,
    queryForwardEnabled: true,
    summaryEnabled: true,
    enabled: true,
    rowVersion: 1,
    checkedAt: 10
  } as const

  it('accepts a connected local process without credential fields', () => {
    expect(externalAgentDtoSchema.parse(base)).toEqual(base)
  })

  it('rejects query forwarding without a query channel', () => {
    expect(
      externalAgentDtoSchema.safeParse({
        ...base,
        controlChannels: ['monitor'],
        queryForwardEnabled: true
      }).success
    ).toBe(false)
  })

  it('rejects login or provider credential fields', () => {
    expect(externalAgentDtoSchema.safeParse({ ...base, apiKey: 'secret' }).success).toBe(false)
    expect(externalAgentDtoSchema.safeParse({ ...base, accessToken: 'secret' }).success).toBe(false)
  })
})

describe('permission policy contract', () => {
  it('accepts the six local capabilities with allow/ask/deny decisions', () => {
    for (const capability of [
      'files',
      'commands',
      'network',
      'external_apps',
      'pet',
      'diagnostics'
    ]) {
      expect(
        permissionPolicyDtoSchema.parse({
          capability,
          decision: 'ask',
          options: {},
          rowVersion: 1,
          updatedAt: 1
        }).capability
      ).toBe(capability)
    }
  })

  it('rejects account and role concepts', () => {
    expect(
      permissionPolicyDtoSchema.safeParse({
        capability: 'files',
        decision: 'allow',
        options: {},
        rowVersion: 1,
        updatedAt: 1,
        role: 'admin'
      }).success
    ).toBe(false)
  })
})
