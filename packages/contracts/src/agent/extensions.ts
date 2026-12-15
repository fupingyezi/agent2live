import { z, type RefinementCtx } from 'zod'

const idSchema = z.string().trim().min(1).max(128)
const nameSchema = z.string().trim().min(1).max(200)
const descriptionSchema = z.string().max(4000)
const versionSchema = z.string().trim().min(1).max(64)
const hashSchema = z.string().regex(/^[0-9a-f]{64}$/)
const rowVersionSchema = z.number().int().positive()
const timestampSchema = z.number().int().nonnegative()

/** 扩展来源：builtin 随应用分发且只读，custom 来自用户安装。 */
export const extensionSourceSchema = z.enum(['builtin', 'custom'])
export type ExtensionSource = z.infer<typeof extensionSourceSchema>

/** 桌宠可安装的扩展类型。 */
export const petExtensionKindSchema = z.enum(['tool', 'mcp', 'skill'])
export type PetExtensionKind = z.infer<typeof petExtensionKindSchema>

export const petResourceStatusSchema = z.enum([
  'ready',
  'needs_test',
  'reauthorization_required',
  'partial',
  'unavailable'
])
export type PetResourceStatus = z.infer<typeof petResourceStatusSchema>

export const mcpTransportSchema = z.enum(['stdio', 'http', 'sse'])
export type McpTransport = z.infer<typeof mcpTransportSchema>

export const mcpConnectionStatusSchema = z.enum(['pending', 'connected', 'failed', 'needs_auth'])
export type McpConnectionStatus = z.infer<typeof mcpConnectionStatusSchema>

export const customToolStatusSchema = z.enum(['ready', 'invalid', 'deleted'])
export const customToolApprovalSchema = z.enum(['never', 'policy', 'always'])

/** 来源与只读标志必须匹配：内置资源只读，自定义资源可改，防止越权改写内置项。 */
const sourceReadOnlyRefinement = {
  check(value: { source: ExtensionSource; readOnly: boolean }, context: RefinementCtx): void {
    if (value.source === 'builtin' && !value.readOnly) {
      context.addIssue({
        code: 'custom',
        path: ['readOnly'],
        message: 'built-in resources must be read-only'
      })
    }
    if (value.source === 'custom' && value.readOnly) {
      context.addIssue({
        code: 'custom',
        path: ['readOnly'],
        message: 'custom resources cannot be read-only'
      })
    }
  }
}

/** 三类扩展共用的列表字段；rowVersion 用于条件更新，避免并发覆盖。 */
const petItemBaseShape = {
  id: idSchema,
  source: extensionSourceSchema,
  name: nameSchema,
  description: descriptionSchema,
  status: petResourceStatusSchema,
  enabled: z.boolean(),
  readOnly: z.boolean(),
  rowVersion: z.number().int().nonnegative()
}

const petToolItemObject = z
  .object({
    ...petItemBaseShape,
    extensionKind: z.literal('tool'),
    version: versionSchema,
    contentHash: hashSchema,
    approval: customToolApprovalSchema
  })
  .strict()

const petMcpItemObject = z
  .object({
    ...petItemBaseShape,
    extensionKind: z.literal('mcp'),
    transport: mcpTransportSchema,
    connectionStatus: mcpConnectionStatusSchema,
    toolCount: z.number().int().nonnegative(),
    contentHash: hashSchema
  })
  .strict()

const petSkillItemObject = z
  .object({
    ...petItemBaseShape,
    extensionKind: z.literal('skill'),
    version: versionSchema,
    contentHash: hashSchema,
    fileCount: z.number().int().nonnegative(),
    allowedToolCount: z.number().int().nonnegative()
  })
  .strict()

export const petToolItemSchema = petToolItemObject.superRefine(sourceReadOnlyRefinement.check)
export const petMcpItemSchema = petMcpItemObject.superRefine(sourceReadOnlyRefinement.check)
export const petSkillItemSchema = petSkillItemObject.superRefine(sourceReadOnlyRefinement.check)

/** 按 extensionKind 区分的扩展联合，三类都校验来源与只读标志的一致性。 */
export const petExtensionItemSchema = z
  .discriminatedUnion('extensionKind', [petToolItemObject, petMcpItemObject, petSkillItemObject])
  .superRefine(sourceReadOnlyRefinement.check)
export type PetExtensionItem = z.infer<typeof petExtensionItemSchema>

export const mcpServerDtoSchema = z
  .object({
    id: idSchema,
    source: extensionSourceSchema,
    name: nameSchema,
    transport: mcpTransportSchema,
    connectionStatus: mcpConnectionStatusSchema,
    toolCount: z.number().int().nonnegative(),
    contentHash: hashSchema,
    enabled: z.boolean(),
    readOnly: z.boolean(),
    rowVersion: rowVersionSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema
  })
  .strict()
  .superRefine(sourceReadOnlyRefinement.check)
export type McpServerDto = z.infer<typeof mcpServerDtoSchema>

export const customToolDtoSchema = z
  .object({
    id: idSchema,
    source: z.literal('custom'),
    name: nameSchema,
    description: descriptionSchema,
    version: versionSchema,
    contentHash: hashSchema,
    status: customToolStatusSchema,
    enabled: z.boolean(),
    readOnly: z.literal(false),
    approval: customToolApprovalSchema,
    rowVersion: rowVersionSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema
  })
  .strict()
export type CustomToolDto = z.infer<typeof customToolDtoSchema>

export const externalAgentAppSchema = z.enum(['claude', 'codex'])
export type ExternalAgentApp = z.infer<typeof externalAgentAppSchema>

export const externalAgentDetectionStatusSchema = z.enum(['not_detected', 'detected'])
export const externalAgentProcessStatusSchema = z.enum(['stopped', 'running', 'unavailable'])
export const externalAgentConnectionStatusSchema = z.enum([
  'disconnected',
  'monitor_only',
  'connected',
  'incompatible',
  'error'
])
export const externalAgentControlChannelSchema = z.enum(['monitor', 'query'])
export type ExternalAgentControlChannel = z.infer<typeof externalAgentControlChannelSchema>

export const permissionCapabilitySchema = z.enum([
  'files',
  'commands',
  'network',
  'external_apps',
  'pet',
  'diagnostics'
])
export type PermissionCapability = z.infer<typeof permissionCapabilitySchema>

export const permissionDecisionSchema = z.enum(['allow', 'ask', 'deny'])
export type PermissionDecision = z.infer<typeof permissionDecisionSchema>

export const permissionOverridesSchema = z
  .object({
    files: permissionDecisionSchema.optional(),
    commands: permissionDecisionSchema.optional(),
    network: permissionDecisionSchema.optional(),
    external_apps: permissionDecisionSchema.optional(),
    pet: permissionDecisionSchema.optional(),
    diagnostics: permissionDecisionSchema.optional()
  })
  .strict()
export type PermissionOverrides = z.infer<typeof permissionOverridesSchema>

/** 外部 Agent 配置；启用要求进程在运行、转发查询要求具备 query 控制通道，通道不可重复。 */
export const externalAgentDtoSchema = z
  .object({
    id: idSchema,
    source: z.literal('external'),
    app: externalAgentAppSchema,
    name: nameSchema,
    version: z.string().trim().min(1).max(128).nullable(),
    detectionStatus: externalAgentDetectionStatusSchema,
    processStatus: externalAgentProcessStatusSchema,
    connectionStatus: externalAgentConnectionStatusSchema,
    controlChannels: z.array(externalAgentControlChannelSchema).max(2),
    allowedWorkspaces: z.array(z.string().min(1).max(4096)).max(32),
    permissionOverrides: permissionOverridesSchema,
    monitorEnabled: z.boolean(),
    queryForwardEnabled: z.boolean(),
    summaryEnabled: z.boolean(),
    enabled: z.boolean(),
    rowVersion: rowVersionSchema,
    checkedAt: timestampSchema.nullable()
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.controlChannels).size !== value.controlChannels.length) {
      context.addIssue({
        code: 'custom',
        path: ['controlChannels'],
        message: 'control channels must be unique'
      })
    }
    if (value.queryForwardEnabled && !value.controlChannels.includes('query')) {
      context.addIssue({
        code: 'custom',
        path: ['queryForwardEnabled'],
        message: 'query forwarding requires a query control channel'
      })
    }
    if (value.enabled && value.processStatus !== 'running') {
      context.addIssue({
        code: 'custom',
        path: ['enabled'],
        message: 'enabled external Agent requires a running process'
      })
    }
  })
export type ExternalAgentDto = z.infer<typeof externalAgentDtoSchema>

export const builtinAgentDtoSchema = z
  .object({
    id: idSchema,
    source: z.literal('builtin'),
    name: nameSchema,
    description: descriptionSchema,
    model: z.string().min(1).max(200).nullable(),
    readOnly: z.literal(true)
  })
  .strict()
export type BuiltinAgentDto = z.infer<typeof builtinAgentDtoSchema>

export const agentListItemSchema = z.union([builtinAgentDtoSchema, externalAgentDtoSchema])
export type AgentListItem = z.infer<typeof agentListItemSchema>

export const permissionPolicyDtoSchema = z
  .object({
    capability: permissionCapabilitySchema,
    decision: permissionDecisionSchema,
    options: z.record(z.unknown()),
    rowVersion: rowVersionSchema,
    updatedAt: timestampSchema
  })
  .strict()
export type PermissionPolicyDto = z.infer<typeof permissionPolicyDtoSchema>

/** 启停扩展必须携带当前 contentHash，内容变更后旧请求失效。 */
export const extensionEnableInputSchema = z
  .object({
    version: versionSchema.optional(),
    contentHash: hashSchema,
    enabled: z.boolean()
  })
  .strict()
export type ExtensionEnableInput = z.infer<typeof extensionEnableInputSchema>

export const updateExternalAgentInputSchema = z
  .object({
    name: nameSchema.optional(),
    allowedWorkspaces: z.array(z.string().min(1).max(4096)).max(32).optional(),
    permissionOverrides: permissionOverridesSchema.optional(),
    monitorEnabled: z.boolean().optional(),
    queryForwardEnabled: z.boolean().optional(),
    summaryEnabled: z.boolean().optional(),
    enabled: z.boolean().optional()
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'patch is empty' })
export type UpdateExternalAgentInput = z.infer<typeof updateExternalAgentInputSchema>

export const updatePermissionPolicyInputSchema = z
  .object({
    capability: permissionCapabilitySchema,
    decision: permissionDecisionSchema,
    options: z.record(z.unknown()).optional()
  })
  .strict()
export type UpdatePermissionPolicyInput = z.infer<typeof updatePermissionPolicyInputSchema>
