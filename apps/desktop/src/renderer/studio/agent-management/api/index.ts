import type {
  AgentListItem,
  ExtensionEnableInput,
  PermissionPolicyDto,
  PetExtensionItem,
  PetExtensionKind,
  UpdateExternalAgentInput,
  UpdatePermissionPolicyInput
} from '@agent2live/contracts'
import { api } from '@studio/api'
import { protectCustomToolSecrets } from './custom-tool-secrets'
import { protectMcpSecrets } from './mcp-secrets'

interface ItemsResponse<T> {
  items: T[]
}

function withSignal(signal?: AbortSignal): { signal?: AbortSignal } {
  return signal === undefined ? {} : { signal }
}

export interface PetExtensionGroups {
  schemaVersion: 'extensions/1'
  tools: { builtin: PetExtensionItem[]; custom: PetExtensionItem[] }
  mcpServers: { builtin: PetExtensionItem[]; custom: PetExtensionItem[] }
  skills: { builtin: PetExtensionItem[]; custom: PetExtensionItem[] }
  counts: { builtin: number; custom: number }
}

export function listPetExtensions(signal?: AbortSignal): Promise<PetExtensionGroups> {
  return api.request('/api/v1/extensions/pet-resources', withSignal(signal))
}

const KIND_PATH: Record<PetExtensionKind, string> = {
  tool: 'tools',
  mcp: 'mcp-servers',
  skill: 'skills'
}

export function enableExtension(
  kind: PetExtensionKind,
  id: string,
  input: ExtensionEnableInput,
  rowVersion: number
): Promise<PetExtensionItem> {
  return api.request(`/api/v1/extensions/${KIND_PATH[kind]}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: input,
    ifMatch: rowVersion
  })
}

export async function listAgents(signal?: AbortSignal): Promise<AgentListItem[]> {
  const response = await api.request<ItemsResponse<AgentListItem>>('/api/v1/agents', withSignal(signal))
  return response.items
}

export async function listExternalAgents(signal?: AbortSignal): Promise<AgentListItem[]> {
  const response = await api.request<ItemsResponse<AgentListItem>>(
    '/api/v1/external-agents',
    withSignal(signal)
  )
  return response.items
}

export function updateExternalAgent(
  id: string,
  input: UpdateExternalAgentInput,
  rowVersion: number
): Promise<AgentListItem> {
  return api.request(`/api/v1/external-agents/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: input,
    ifMatch: rowVersion
  })
}

export function detectExternalAgent(id: string): Promise<AgentListItem> {
  return api.request(`/api/v1/external-agents/${encodeURIComponent(id)}/detect`, {
    method: 'POST'
  })
}

export async function previewCustomTool(input: unknown): Promise<Record<string, unknown>> {
  const bridge = window.agent2live
  if (!bridge) throw new Error('agent2live preload bridge is unavailable')
  const refs: string[] = []
  const protectedInput = await protectCustomToolSecrets(
    input,
    (secret) => bridge.secrets.store(secret),
    async (secretRef) => {
      await bridge.secrets.delete(secretRef)
    },
    (secretRef) => refs.push(secretRef)
  )
  try {
    return await api.request('/api/v1/extensions/tool-imports/preview', {
      method: 'POST',
      body: protectedInput
    })
  } finally {
    await Promise.allSettled(
      refs.map(async (secretRef) => {
        await bridge.secrets.delete(secretRef)
      })
    )
  }
}

export async function commitCustomTool(input: unknown): Promise<ItemsResponse<PetExtensionItem>> {
  const bridge = window.agent2live
  if (!bridge) throw new Error('agent2live preload bridge is unavailable')
  const refs: string[] = []
  try {
    const protectedInput = await protectCustomToolSecrets(
      input,
      (secret) => bridge.secrets.store(secret),
      async (secretRef) => {
        await bridge.secrets.delete(secretRef)
      },
      (secretRef) => refs.push(secretRef)
    )
    return await api.request('/api/v1/extensions/tool-imports/commit', {
      method: 'POST',
      body: protectedInput
    })
  } catch (error) {
    await Promise.allSettled(
      refs.map(async (secretRef) => {
        await bridge.secrets.delete(secretRef)
      })
    )
    throw error
  }
}

function skillForm(file: File): FormData {
  const form = new FormData()
  form.set('archive', file, file.name)
  return form
}

export function previewSkill(file: File): Promise<Record<string, unknown>> {
  return api.request('/api/v1/extensions/skill-imports/preview', {
    method: 'POST',
    body: skillForm(file)
  })
}

export function installSkill(file: File): Promise<Record<string, unknown>> {
  return api.request('/api/v1/extensions/skill-imports', {
    method: 'POST',
    body: skillForm(file)
  })
}

export function previewMcpImport(input: unknown): Promise<Record<string, unknown>> {
  return api.request('/api/v1/extensions/mcp-server-imports/preview', {
    method: 'POST',
    body: input
  })
}

export async function commitMcpImport(input: unknown): Promise<Record<string, unknown>> {
  const bridge = window.agent2live
  if (!bridge) throw new Error('agent2live preload bridge is unavailable')
  const secretRefs: string[] = []
  try {
    const protectedInput = await protectMcpSecrets(
      input,
      (secret) => bridge.secrets.store(secret),
      async (secretRef) => {
        await bridge.secrets.delete(secretRef)
      },
      (secretRef) => secretRefs.push(secretRef)
    )
    return await api.request('/api/v1/extensions/mcp-server-imports/commit', {
      method: 'POST',
      body: protectedInput
    })
  } catch (error) {
    await Promise.allSettled(
      secretRefs.map(async (secretRef) => {
        await bridge.secrets.delete(secretRef)
      })
    )
    throw error
  }
}

export function deleteExtension(kind: PetExtensionKind, id: string, version?: string): Promise<void> {
  const suffix = kind === 'skill' && version ? `/${encodeURIComponent(version)}` : ''
  return api.request(`/api/v1/extensions/${KIND_PATH[kind]}/${encodeURIComponent(id)}${suffix}`, {
    method: 'DELETE'
  })
}

export interface AboutDto {
  appName: string
  appVersion: string
  runtime: { node: string; electron: string | null }
  dataDirectory: string
  licenses: { name: string; url: string }[]
}

export async function getAbout(signal?: AbortSignal): Promise<AboutDto> {
  return api.request('/api/v1/system/about', withSignal(signal))
}

export async function listPermissionPolicies(signal?: AbortSignal): Promise<PermissionPolicyDto[]> {
  const response = await api.request<ItemsResponse<PermissionPolicyDto>>(
    '/api/v1/system/permission-policies',
    withSignal(signal)
  )
  return response.items
}

export function updatePermissionPolicy(
  input: UpdatePermissionPolicyInput,
  rowVersion: number
): Promise<PermissionPolicyDto> {
  return api.request('/api/v1/system/permission-policies', {
    method: 'PATCH',
    body: input,
    ifMatch: rowVersion
  })
}
