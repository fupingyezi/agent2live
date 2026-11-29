import { z } from 'zod'
import {
  live2dLayerDocumentStateSchema,
  live2dRigDocumentStateSchema,
  rigOperationsSchema,
  validateRigOperations,
  type Live2DLayerDocumentItem,
  type Live2DRigDocumentState,
  type RigOperation
} from '@agent2live/contracts'
import { defineTool, type ToolHandle, type ToolScope } from '@agent2live/agent-runtime'
import { AppError } from '../../errors'
import type { Live2DDocumentService } from '../../live2d/documents'
import {
  RIG_AGENT_TOOL_VERSION,
  readRigStateSummary,
  rigStateSummarySchema,
  type RigPreviewAdapter
} from '../../live2d/rig/rig-agent-tools'

export const LIVE2D_RIG_DOCUMENT_SCOPE_KIND = 'live2dDocument'

export const RIG_READ_STATE_TOOL_ID = 'rig.read_state'

export const RIG_PREVIEW_PROPOSALS_TOOL_ID = 'rig.preview_proposals'

const entityIdSchema = z.string().min(1).max(64)

const READ_TIMEOUT_MS = 10_000

const PREVIEW_TIMEOUT_MS = 60_000

const READ_MAX_OUTPUT_BYTES = 64 * 1024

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

export interface RigAgentToolDeps {
  documents: Pick<Live2DDocumentService, 'get' | 'listVersionDocuments'>
  previews: RigPreviewAdapter
}

function parseRigState(document: ReturnType<Live2DDocumentService['get']>): Live2DRigDocumentState {
  const parsed = live2dRigDocumentStateSchema.safeParse(document.state)
  if (!parsed.success) {
    throw new AppError('REQUEST_INVALID', { reason: 'rig document has no valid rig state' })
  }
  return parsed.data
}

function layerItemsOf(
  documents: Pick<Live2DDocumentService, 'listVersionDocuments'>,
  versionId: string
): Live2DLayerDocumentItem[] {
  const layerDocument = documents
    .listVersionDocuments(versionId)
    .find((document) => document.kind === 'layers')
  if (!layerDocument) {
    throw new Error('rig document has no layer document')
  }
  const parsed = live2dLayerDocumentStateSchema.safeParse(layerDocument.state)
  if (!parsed.success) {
    throw new Error('layer document has no valid layer state')
  }
  return parsed.data.items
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
  const validation = validateRigOperations(state.data, parsed.data.operations, {
    actor: 'ai',
    layerItems: layerItemsOf(documents, document.live2dProjectVersionId)
  })
  if (!validation.valid) {
    const blockers = validation.blockers.map((blocker) => `${blocker.code}: ${blocker.message}`).join('; ')
    throw new Error(`${toolId} operations are invalid: ${blockers}`)
  }
}

/** 工具只能绑定到运行自身的绑定文档，基底 hash 取宿主读取的当前内容。 */
function rigDocumentScope(
  deps: Pick<RigAgentToolDeps, 'documents'>,
  toolId: string,
  validate?: (value: unknown) => void
): ToolScope {
  return {
    kinds: [LIVE2D_RIG_DOCUMENT_SCOPE_KIND],
    requiresBase: true,
    async resolveBinding(value, context) {
      if (context.run.scope.kind !== LIVE2D_RIG_DOCUMENT_SCOPE_KIND) {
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
          kind: LIVE2D_RIG_DOCUMENT_SCOPE_KIND,
          id: document.id,
          baseHash: document.contentHash
        }
      }
    }
  }
}

function toolParameters(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return { type: 'object', properties, required }
}

/**
 * 绑定助手的宿主工具：读取返回有界摘要与图层兼容性，预览只登记隔离工程的前后图。
 * 两者都不写入绑定文档；候选写入发生在运行收尾阶段，用户接受后才进入文档历史。
 */
export function createRigAgentToolHandles(input: RigAgentToolDeps): readonly ToolHandle[] {
  const readState = defineTool(
    {
      id: RIG_READ_STATE_TOOL_ID,
      version: RIG_AGENT_TOOL_VERSION,
      description: '读取绑定文档的参数、部件、绑定依赖与图层兼容性摘要。',
      inputSchema: rigReadStateInputSchema,
      outputSchema: rigStateSummarySchema,
      parametersJson: toolParameters({ documentId: { type: 'string' } }, ['documentId']),
      sideEffect: 'read',
      approval: 'never',
      scope: rigDocumentScope(input, RIG_READ_STATE_TOOL_ID),
      timeoutMs: READ_TIMEOUT_MS,
      maxOutputBytes: READ_MAX_OUTPUT_BYTES,
      concurrency: 'safe'
    },
    async (value) => readRigStateSummary(input.documents, value)
  )

  // 预览只读隔离工程，既不创建候选也不写绑定文档，因此不需要审批。
  const previewProposals = defineTool(
    {
      id: RIG_PREVIEW_PROPOSALS_TOOL_ID,
      version: RIG_AGENT_TOOL_VERSION,
      description: '在隔离 PSD2Live 工程中渲染绑定操作的前后预览并登记图片资产。',
      inputSchema: rigPreviewProposalsInputSchema,
      outputSchema: rigPreviewProposalsResultSchema,
      parametersJson: toolParameters(
        { documentId: { type: 'string' }, operations: { type: 'array', items: { type: 'object' } } },
        ['documentId', 'operations']
      ),
      sideEffect: 'read',
      approval: 'never',
      scope: rigDocumentScope(input, RIG_PREVIEW_PROPOSALS_TOOL_ID, (value) =>
        validatePreviewInput(input.documents, value, RIG_PREVIEW_PROPOSALS_TOOL_ID)
      ),
      timeoutMs: PREVIEW_TIMEOUT_MS,
      maxOutputBytes: PREVIEW_MAX_OUTPUT_BYTES,
      concurrency: 'safe'
    },
    async (value, context) => {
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
  )

  return [readState, previewProposals]
}
