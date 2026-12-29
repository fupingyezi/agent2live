/** 绑定功能区的模型侧工具：读绑定摘要、渲染候选操作的前后预览，都不写入文档。 */
import { z } from 'zod'
import {
  RIG_VALIDATE_TOOL_ID,
  live2dRigDocumentStateSchema,
  rigOperationsSchema,
  rigValidateInputSchema,
  rigValidateResultSchema,
  type RigOperation
} from '@agent2live/contracts'
import { staticToolUI, defineTool, type ToolHandle, type ToolScope } from '@agent2live/agent-runtime'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { Live2DDocumentService } from '../documents'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import { layerItemsOf, parseRigState } from './document'
import { readRigStateSummary, rigStateSummarySchema } from './state-summary'
import { bindingIssue } from './mesh-bindings'
import { evaluateRigProposal } from './rig-agent-validation'
import type { RigPreviewAdapter } from './preview-adapter'

export const LIVE2D_RIG_AGENT_TOOL_VERSION = '1.0.0'

export const RIG_READ_STATE_TOOL_ID = 'rig.read_state'

export const RIG_PREVIEW_PROPOSALS_TOOL_ID = 'rig.preview_proposals'

export { RIG_VALIDATE_TOOL_ID }

const entityIdSchema = z.string().min(1).max(64)

const READ_TIMEOUT_MS = 120_000

const PREVIEW_TIMEOUT_MS = 125_000

const READ_MAX_OUTPUT_BYTES = 256 * 1024

const PREVIEW_MAX_OUTPUT_BYTES = 16 * 1024

export const rigReadStateInputSchema = z.object({ documentId: entityIdSchema }).strict()

export type RigReadStateInput = z.infer<typeof rigReadStateInputSchema>

export const rigPreviewProposalsInputSchema = z
  .object({
    documentId: entityIdSchema,
    operations: rigOperationsSchema
  })
  .strict()

export type RigPreviewProposalsInput = z.infer<typeof rigPreviewProposalsInputSchema>

export const rigPreviewProposalsResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-rig-preview/1'),
    documentId: entityIdSchema,
    beforeAssetIds: z.array(entityIdSchema).max(8),
    afterAssetIds: z.array(entityIdSchema).max(8),
    previewUrls: z.array(z.string().min(1).max(500)).max(8)
  })
  .strict()

export type RigPreviewProposalsResult = z.infer<typeof rigPreviewProposalsResultSchema>

function imageMimeTypeOf(mediaType: string): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  return mediaType === 'image/png' || mediaType === 'image/jpeg' || mediaType === 'image/webp'
    ? mediaType
    : null
}

export interface RigAgentToolDeps {
  documents: Pick<Live2DDocumentService, 'get' | 'listVersionDocuments'>
  assets: Pick<AssetService, 'getAsset'>
  previews: RigPreviewAdapter
}

/**
 * 预览工具只渲染语义有效的操作：未知部件、外部图层与绑定状态变更都在策略层拒绝，
 * 避免为非法输入启动隔离 PSD2Live 进程。
 */
function validatePreviewInput(
  documents: Pick<Live2DDocumentService, 'get' | 'listVersionDocuments'>,
  value: unknown,
  toolId: string
): void {
  const parsed = rigPreviewProposalsInputSchema.safeParse(value)
  if (!parsed.success) return
  const document = documents.get(parsed.data.documentId)
  if (document.kind !== 'rig') return
  const state = live2dRigDocumentStateSchema.safeParse(document.state)
  if (!state.success) {
    throw new Error(`${toolId} requires a valid rig state`)
  }
  const validation = evaluateRigProposal({
    operations: parsed.data.operations,
    facts: {
      documentId: document.id,
      state: state.data,
      targetPartIds: [],
      layerItems: layerItemsOf(documents, document.live2dProjectVersionId).layerItems
    }
  })
  if (!validation.candidateState) {
    const blockers = validation.issues.map((issue) => `${issue.code}: ${issue.message}`).join('; ')
    throw new Error(`${toolId} operations are invalid: ${blockers}`)
  }
}

function targetPartIdsFromSnapshot(snapshot: unknown): string[] {
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return []
  const value = (snapshot as Record<string, unknown>).targetPartIds
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []
}

/** 工具只能绑定到运行自身的绑定文档，基底 hash 取宿主读取的当前内容。 */
function rigDocumentScope(
  deps: Pick<RigAgentToolDeps, 'documents'>,
  toolId: string,
  validate?: (value: unknown) => void
): ToolScope {
  return {
    kinds: [LIVE2D_DOCUMENT_AGENT_SCOPE],
    requiresBase: true,
    async resolveBinding(value, context) {
      if (context.run.scope.kind !== LIVE2D_DOCUMENT_AGENT_SCOPE) {
        throw new Error(`${toolId} requires a live2dDocument run scope`)
      }
      const documentId =
        value !== null && typeof value === 'object' && 'documentId' in value
          ? (value as { documentId?: unknown }).documentId
          : undefined
      if (documentId !== context.run.scope.id) {
        throw new Error(`${toolId} documentId does not match the run scope`)
      }
      const document = deps.documents.get(context.run.scope.id)
      if (document.kind !== 'rig') {
        throw new Error(`${toolId} requires a rig document`)
      }
      validate?.(value)
      return {
        rootScope: context.run.scope,
        resource: {
          kind: LIVE2D_DOCUMENT_AGENT_SCOPE,
          id: document.id,
          baseHash: document.contentHash
        }
      }
    }
  }
}

function createRigValidateTool(input: RigAgentToolDeps): ToolHandle {
  return defineTool({
    id: RIG_VALIDATE_TOOL_ID,
    ui: staticToolUI('read', '校验绑定操作'),
    version: LIVE2D_RIG_AGENT_TOOL_VERSION,
    description:
      '校验类型化绑定操作是否可应用：返回 block（非法范围、重复 id、未知图层、父链环、AI 修改 binder state 等）与 warning（目标部件范围外、文档质量提示）；不写文档、不落候选。',
    inputSchema: rigValidateInputSchema,
    outputSchema: rigValidateResultSchema,
    sideEffect: 'read',
    approval: 'never',
    scope: rigDocumentScope(input, RIG_VALIDATE_TOOL_ID),
    timeoutMs: READ_TIMEOUT_MS,
    maxOutputBytes: READ_MAX_OUTPUT_BYTES,
    concurrency: 'safe',
    execute: async (value, context) => {
      const document = input.documents.get(value.documentId)
      if (document.kind !== 'rig') {
        throw new AppError('REQUEST_INVALID', { reason: 'rig.validate requires a rig document' })
      }
      const state = parseRigState(document)
      const { layerItems } = layerItemsOf(input.documents, document.live2dProjectVersionId)
      const evaluation = evaluateRigProposal({
        operations: value.operations,
        facts: {
          documentId: document.id,
          targetPartIds: targetPartIdsFromSnapshot(context.snapshot),
          state,
          layerItems
        }
      })
      if (
        evaluation.candidateState &&
        state.psd2live &&
        input.previews.readMeshes &&
        value.operations.some((op) => op.type === 'bind_mesh')
      ) {
        const meshes = await input.previews.readMeshes(state.psd2live.sha256, context.signal)
        const issue = bindingIssue(value.operations, meshes)
        if (issue)
          evaluation.issues.unshift({ severity: 'block', code: 'MESH_BINDING_INVALID', message: issue })
      }
      return {
        schemaVersion: 'live2d-rig-validation/1' as const,
        documentId: value.documentId,
        ok: evaluation.issues.every((issue) => issue.severity !== 'block'),
        issues: evaluation.issues
      }
    }
  })
}

/**
 * 绑定助手的宿主工具：读取返回有界摘要与图层兼容性，预览只登记隔离工程的前后图。
 * 两者都不写入绑定文档；候选写入发生在运行收尾阶段，用户接受后才进入文档历史。
 */
export function createRigAgentToolHandles(input: RigAgentToolDeps): readonly ToolHandle[] {
  const readState = defineTool({
    id: RIG_READ_STATE_TOOL_ID,
    ui: staticToolUI('read', '查看绑定'),
    version: LIVE2D_RIG_AGENT_TOOL_VERSION,
    description: '读取绑定工程的参数、网格位置、父变形器、部件与图层兼容性。',
    inputSchema: rigReadStateInputSchema,
    outputSchema: rigStateSummarySchema,
    sideEffect: 'read',
    approval: 'never',
    scope: rigDocumentScope(input, RIG_READ_STATE_TOOL_ID),
    timeoutMs: READ_TIMEOUT_MS,
    maxOutputBytes: READ_MAX_OUTPUT_BYTES,
    concurrency: 'safe',
    execute: async (value, context) => {
      const summary = readRigStateSummary(input.documents, value)
      const project = parseRigState(input.documents.get(value.documentId)).psd2live
      if (project && input.previews.readMeshes)
        summary.meshes = await input.previews.readMeshes(project.sha256, context.signal)
      return summary
    }
  })

  // 预览只读隔离工程，既不创建候选也不写绑定文档，因此不需要审批。
  const previewProposals = defineTool({
    id: RIG_PREVIEW_PROPOSALS_TOOL_ID,
    ui: staticToolUI('read', '预览绑定改动'),
    version: LIVE2D_RIG_AGENT_TOOL_VERSION,
    description: '在隔离 PSD2Live 工程中渲染绑定操作的前后预览并登记图片资产。',
    inputSchema: rigPreviewProposalsInputSchema,
    outputSchema: rigPreviewProposalsResultSchema,
    sideEffect: 'read',
    approval: 'never',
    scope: rigDocumentScope(input, RIG_PREVIEW_PROPOSALS_TOOL_ID, (value) =>
      validatePreviewInput(input.documents, value, RIG_PREVIEW_PROPOSALS_TOOL_ID)
    ),
    timeoutMs: PREVIEW_TIMEOUT_MS,
    maxOutputBytes: PREVIEW_MAX_OUTPUT_BYTES,
    concurrency: 'safe',
    // 前后图是绑定候选的视觉证据；不声明 mediaOutputs 时模型只能看到资产 id。
    mediaOutputs: (output) => previewMedia(input.assets, output),
    execute: async (value, context) => {
      const document = input.documents.get(value.documentId)
      if (document.kind !== 'rig') {
        throw new AppError('REQUEST_INVALID', { reason: 'rig.preview_proposals requires a rig document' })
      }
      const state = parseRigState(document)
      const rendered = await input.previews.render({
        runId: context.runId,
        documentId: document.id,
        projectVersionId: document.live2dProjectVersionId,
        state,
        operations: value.operations as readonly RigOperation[],
        previewOnly: true,
        signal: context.signal
      })
      return {
        schemaVersion: 'live2d-rig-preview/1' as const,
        documentId: document.id,
        beforeAssetIds: rendered.beforeAssetIds.slice(0, 8),
        afterAssetIds: rendered.afterAssetIds.slice(0, 8),
        previewUrls: rendered.previewUrls.slice(0, 8)
      }
    }
  })

  return [readState, previewProposals, createRigValidateTool(input)]
}

function previewMedia(assets: RigAgentToolDeps['assets'], output: unknown) {
  const parsed = rigPreviewProposalsResultSchema.safeParse(output)
  if (!parsed.success) return []
  const items: Array<{
    assetId: string
    mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
    label: string
  }> = []
  const append = (assetIds: readonly string[], label: string): void => {
    for (const assetId of assetIds) {
      try {
        const asset = assets.getAsset(assetId)
        const mimeType = imageMimeTypeOf(asset.mediaType)
        if (mimeType !== null) items.push({ assetId: asset.id, mimeType, label })
      } catch {
        // 资产缺失或不可读时跳过，不阻塞其余预览图进入模型上下文。
      }
    }
  }
  append(parsed.data.beforeAssetIds, '修改前')
  append(parsed.data.afterAssetIds, '修改后')
  return items.slice(0, 8)
}
