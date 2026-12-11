import { z } from 'zod'
import {
  extensionEnableInputSchema,
  updateExternalAgentInputSchema,
  updatePermissionPolicyInputSchema
} from '@agent2live/contracts'
import { empty, json, params, type OperationSpec } from './types'

const extensionIdParams = params({ id: z.string().min(1).max(128) })
const skillVersionParams = params({
  id: z.string().min(1).max(64),
  version: z.string().regex(/^\d+\.\d+\.\d+$/)
})
const externalAgentParams = params({ id: z.string().min(1).max(128) })

export const extensionManagementOperations: OperationSpec[] = [
  {
    group: 'extensions',
    method: 'GET',
    path: '/api/v1/extensions/pet-resources',
    operationId: 'extensions.petResources.list',
    tag: '扩展管理',
    summary: '获取桌宠扩展资源',
    description: '只返回明确提供给桌宠的内置资源和用户自定义资源。',
    responses: { 200: json('PetExtensionGroupsResponse') }
  },
  {
    group: 'extensions',
    method: 'PATCH',
    path: '/api/v1/extensions/tools/:id',
    operationId: 'extensions.tool.enablement',
    tag: '扩展管理',
    summary: '更新自定义工具桌宠启用状态',
    params: extensionIdParams,
    request: { kind: 'json', schema: extensionEnableInputSchema },
    headers: ['if-match'],
    responses: { 200: json('PetExtensionMutationResponse') }
  },
  {
    group: 'extensions',
    method: 'PATCH',
    path: '/api/v1/extensions/mcp-servers/:id',
    operationId: 'extensions.mcp.enablement',
    tag: '扩展管理',
    summary: '更新自定义 MCP 服务桌宠启用状态',
    params: extensionIdParams,
    request: { kind: 'json', schema: extensionEnableInputSchema },
    headers: ['if-match'],
    responses: { 200: json('PetExtensionMutationResponse') }
  },
  {
    group: 'extensions',
    method: 'PATCH',
    path: '/api/v1/extensions/skills/:id',
    operationId: 'extensions.skill.enablement',
    tag: '扩展管理',
    summary: '更新自定义技能桌宠启用状态',
    params: extensionIdParams,
    request: { kind: 'json', schema: extensionEnableInputSchema },
    headers: ['if-match'],
    responses: { 200: json('PetExtensionMutationResponse') }
  },
  {
    group: 'extensions',
    method: 'GET',
    path: '/api/v1/extensions/tools',
    operationId: 'extensions.tools.list',
    tag: '扩展管理',
    summary: '列出自定义工具',
    responses: { 200: json('CustomToolListResponse') }
  },
  {
    group: 'extensions',
    method: 'POST',
    path: '/api/v1/extensions/tool-imports/preview',
    operationId: 'extensions.tool.preview',
    tag: '扩展管理',
    summary: '预览自定义工具清单',
    request: { kind: 'json', schema: z.unknown() },
    responses: { 200: json('CustomToolPreviewResponse') }
  },
  {
    group: 'extensions',
    method: 'POST',
    path: '/api/v1/extensions/tool-imports/commit',
    operationId: 'extensions.tool.commit',
    tag: '扩展管理',
    summary: '保存自定义工具清单',
    request: { kind: 'json', schema: z.unknown() },
    responses: { 200: json('CustomToolCommitResponse') }
  },
  {
    group: 'extensions',
    method: 'DELETE',
    path: '/api/v1/extensions/tools/:id',
    operationId: 'extensions.tool.delete',
    tag: '扩展管理',
    summary: '删除自定义工具',
    params: extensionIdParams,
    responses: { 204: empty }
  },
  {
    group: 'extensions',
    method: 'POST',
    path: '/api/v1/extensions/mcp-server-imports/preview',
    operationId: 'extensions.mcp.preview',
    tag: '扩展管理',
    summary: '预览 MCP JSON 导入',
    request: { kind: 'json', schema: z.unknown() },
    responses: { 200: json('McpImportPreviewResponse') }
  },
  {
    group: 'extensions',
    method: 'POST',
    path: '/api/v1/extensions/mcp-server-imports/commit',
    operationId: 'extensions.mcp.commit',
    tag: '扩展管理',
    summary: '保存 MCP JSON 导入',
    request: { kind: 'json', schema: z.unknown() },
    responses: { 200: json('McpImportCommitResponse') }
  },
  {
    group: 'extensions',
    method: 'GET',
    path: '/api/v1/extensions/skills',
    operationId: 'extensions.skills.list',
    tag: '扩展管理',
    summary: '列出自定义技能',
    responses: { 200: json('SkillListResponse') }
  },
  {
    group: 'extensions',
    method: 'POST',
    path: '/api/v1/extensions/skill-imports/preview',
    operationId: 'extensions.skill.preview',
    tag: '扩展管理',
    summary: '预览技能 zip 包',
    request: { kind: 'multipart-file', fileField: 'archive', mediaTypes: ['application/zip'] },
    responses: { 200: json('SkillPreviewResponse') }
  },
  {
    group: 'extensions',
    method: 'POST',
    path: '/api/v1/extensions/skill-imports',
    operationId: 'extensions.skill.install',
    tag: '扩展管理',
    summary: '安装技能 zip 包',
    request: { kind: 'multipart-file', fileField: 'archive', mediaTypes: ['application/zip'] },
    responses: { 200: json('SkillInstallResponse') }
  },
  {
    group: 'extensions',
    method: 'DELETE',
    path: '/api/v1/extensions/skills/:id/:version',
    operationId: 'extensions.skill.delete',
    tag: '扩展管理',
    summary: '删除自定义技能版本',
    params: skillVersionParams,
    responses: { 204: empty }
  },
  {
    group: 'extensions',
    method: 'GET',
    path: '/api/v1/agents',
    operationId: 'agents.list',
    tag: '扩展管理',
    summary: '列出桌宠智能体',
    responses: { 200: json('AgentListResponse') }
  },
  {
    group: 'extensions',
    method: 'GET',
    path: '/api/v1/external-agents',
    operationId: 'externalAgents.list',
    tag: '扩展管理',
    summary: '列出外部本地进程智能体',
    responses: { 200: json('AgentListResponse') }
  },
  {
    group: 'extensions',
    method: 'GET',
    path: '/api/v1/external-agents/:id',
    operationId: 'externalAgents.get',
    tag: '扩展管理',
    summary: '获取外部本地进程智能体',
    params: externalAgentParams,
    responses: { 200: json('ExternalAgentResponse') }
  },
  {
    group: 'extensions',
    method: 'PATCH',
    path: '/api/v1/external-agents/:id',
    operationId: 'externalAgents.update',
    tag: '扩展管理',
    summary: '更新外部智能体配置',
    params: externalAgentParams,
    request: { kind: 'json', schema: updateExternalAgentInputSchema },
    headers: ['if-match'],
    responses: { 200: json('ExternalAgentResponse') }
  },
  {
    group: 'extensions',
    method: 'POST',
    path: '/api/v1/external-agents/:id/detect',
    operationId: 'externalAgents.detect',
    tag: '扩展管理',
    summary: '检测本地 Agent 进程',
    params: externalAgentParams,
    responses: { 200: json('ExternalAgentResponse') }
  },
  {
    group: 'extensions',
    method: 'POST',
    path: '/api/v1/external-agents/:id/test',
    operationId: 'externalAgents.test',
    tag: '扩展管理',
    summary: '测试本地 Agent 控制通道',
    params: externalAgentParams,
    responses: { 200: json('ExternalAgentResponse') }
  },
  {
    group: 'extensions',
    method: 'GET',
    path: '/api/v1/system/permission-policies',
    operationId: 'system.permissionPolicies.list',
    tag: '扩展管理',
    summary: '列出本地权限策略',
    responses: { 200: json('PermissionPolicyListResponse') }
  },
  {
    group: 'extensions',
    method: 'PATCH',
    path: '/api/v1/system/permission-policies',
    operationId: 'system.permissionPolicies.update',
    tag: '扩展管理',
    summary: '更新本地权限策略',
    request: { kind: 'json', schema: updatePermissionPolicyInputSchema },
    headers: ['if-match'],
    responses: { 200: json('PermissionPolicyResponse') }
  },
  {
    group: 'extensions',
    method: 'GET',
    path: '/api/v1/system/about',
    operationId: 'system.about',
    tag: '扩展管理',
    summary: '获取应用信息',
    responses: { 200: json('AboutResponse') }
  }
]
