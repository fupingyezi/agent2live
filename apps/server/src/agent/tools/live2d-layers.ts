import { z } from 'zod'
import {
  live2dDecomposeProviderConfigSchema,
  live2dDecomposeParametersSchema,
  live2dDecomposeRunProviderModeSchema,
  live2dLayerDecompositionSchema,
  live2dLayerDocumentStateSchema,
  type Live2DLayerDecomposition,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { defineTool, type ToolHandle, type ToolScope } from '@agent2live/agent-runtime'
import type { Live2DDocumentService } from '../../live2d/documents'
import { preparationLayerArtAssetId } from '../../live2d/preparation/layer-art'
import type { PsdAssetService } from '../../live2d/layers/psd-assets'

/** 导入回调只拿到运行标识与取消信号；解析器与资产读取由宿主注入。 */
export interface LayerToolContext {
  runId: string
  signal: AbortSignal
}

export const LIVE2D_LAYER_SCOPE_KIND = 'live2dDocument'

export const LAYERS_TOOL_VERSION = '1.0.0'

export const LAYERS_IMPORT_PSD_TOOL_ID = 'layers.import_psd'

export const LAYERS_DECOMPOSE_TOOL_ID = 'layers.decompose'

/** 导入包含逐层原生像素编码，超时留出与本机大 PSD 解析相当的余量。 */
const IMPORT_TIMEOUT_MS = 180_000

/** 远程分解包含排队与下载，工具超时覆盖提供方总超时并留给本地 PSD 解析一段余量。 */
const DECOMPOSE_TIMEOUT_MS = 660_000

const IMPORT_MAX_OUTPUT_BYTES = 1024 * 1024

const DECOMPOSE_MAX_OUTPUT_BYTES = 4 * 1024 * 1024

const entityIdSchema = z.string().min(1).max(64)

export const layersImportPsdInputSchema = z
  .object({
    documentId: entityIdSchema,
    psdAssetId: entityIdSchema
  })
  .strict()

export type LayersImportPsdInput = z.infer<typeof layersImportPsdInputSchema>

export const layersDecomposeInputSchema = z
  .object({
    documentId: entityIdSchema,
    preparationDocumentId: entityIdSchema,
    layerReadyArtAssetId: entityIdSchema,
    providerMode: live2dDecomposeRunProviderModeSchema,
    providerConfig: live2dDecomposeProviderConfigSchema.optional(),
    parameters: live2dDecomposeParametersSchema.optional(),
    consentHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional()
  })
  .strict()

export type LayersDecomposeInput = z.infer<typeof layersDecomposeInputSchema>

export type ImportPsdCallback = (
  input: LayersImportPsdInput,
  context: LayerToolContext
) => Record<string, unknown> | Promise<Record<string, unknown>>

export type DecomposeCallback = (
  input: LayersDecomposeInput,
  context: LayerToolContext
) => Live2DLayerDecomposition | Promise<Live2DLayerDecomposition>

export interface LayerToolHandlesInput {
  documents: Pick<Live2DDocumentService, 'get'>
  psdAssets: Pick<PsdAssetService, 'get'>
  importPsd: ImportPsdCallback
  decompose: DecomposeCallback
}

function parseScopeInput<T>(schema: z.ZodType<T>, value: unknown, toolId: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new Error(`${toolId} input is invalid for scope binding`)
  }
  return parsed.data
}

/**
 * 导入工具绑定到 run 的单一图层文档：文档 id、文档种类、PSD 资产存在性都必须在
 * 宿主侧重新解析，基底 hash 取当前文档，运行期间的文档改写会让策略层先于回调拒绝。
 */
function layersImportScope(input: LayerToolHandlesInput): ToolScope {
  return {
    kinds: [LIVE2D_LAYER_SCOPE_KIND],
    requiresBase: true,
    async resolveBinding(value, context) {
      if (context.run.scope.kind !== LIVE2D_LAYER_SCOPE_KIND) {
        throw new Error(`${LAYERS_IMPORT_PSD_TOOL_ID} requires a live2dDocument run scope`)
      }
      const parsed = parseScopeInput(layersImportPsdInputSchema, value, LAYERS_IMPORT_PSD_TOOL_ID)
      if (parsed.documentId !== context.run.scope.id) {
        throw new Error(`${LAYERS_IMPORT_PSD_TOOL_ID} documentId does not match the run scope`)
      }
      const document = input.documents.get(context.run.scope.id)
      if (document.kind !== 'layers') {
        throw new Error(`${LAYERS_IMPORT_PSD_TOOL_ID} requires a layers document`)
      }
      input.psdAssets.get(parsed.psdAssetId)
      return {
        rootScope: context.run.scope,
        resource: {
          kind: LIVE2D_LAYER_SCOPE_KIND,
          id: document.id,
          baseHash: document.contentHash
        }
      }
    }
  }
}

/**
 * 分解只读取准备文档当前接受的分层用立绘：同一版本的准备文档、资产 id 与请求三者
 * 必须一致，准备文档被替换后旧运行在远程调用前即失去绑定。
 */
function layersDecomposeScope(input: LayerToolHandlesInput): ToolScope {
  return {
    kinds: [LIVE2D_LAYER_SCOPE_KIND],
    requiresBase: true,
    async resolveBinding(value, context) {
      if (context.run.scope.kind !== LIVE2D_LAYER_SCOPE_KIND) {
        throw new Error(`${LAYERS_DECOMPOSE_TOOL_ID} requires a live2dDocument run scope`)
      }
      const parsed = parseScopeInput(layersDecomposeInputSchema, value, LAYERS_DECOMPOSE_TOOL_ID)
      if (parsed.documentId !== context.run.scope.id) {
        throw new Error(`${LAYERS_DECOMPOSE_TOOL_ID} documentId does not match the run scope`)
      }
      const document = input.documents.get(context.run.scope.id)
      if (document.kind !== 'layers') {
        throw new Error(`${LAYERS_DECOMPOSE_TOOL_ID} requires a layers document`)
      }
      const preparation = input.documents.get(parsed.preparationDocumentId)
      if (preparation.kind !== 'preparation') {
        throw new Error(`${LAYERS_DECOMPOSE_TOOL_ID} requires a preparation document`)
      }
      if (preparation.live2dProjectVersionId !== document.live2dProjectVersionId) {
        throw new Error(`${LAYERS_DECOMPOSE_TOOL_ID} preparation document belongs to another version`)
      }
      const acceptedLayerReadyArt = preparationLayerArtAssetId(preparation.state)
      if (
        typeof acceptedLayerReadyArt !== 'string' ||
        acceptedLayerReadyArt.length === 0 ||
        acceptedLayerReadyArt !== parsed.layerReadyArtAssetId
      ) {
        throw new Error(`${LAYERS_DECOMPOSE_TOOL_ID} layer-ready art does not match the preparation document`)
      }
      return {
        rootScope: context.run.scope,
        resource: {
          kind: LIVE2D_LAYER_SCOPE_KIND,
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

export function createLayerToolHandles(input: LayerToolHandlesInput): readonly ToolHandle[] {
  const importPsd = defineTool(
    {
      id: LAYERS_IMPORT_PSD_TOOL_ID,
      version: LAYERS_TOOL_VERSION,
      description: '把已登记的 PSD 资产归一化为冻结的图层文档候选。',
      inputSchema: layersImportPsdInputSchema,
      outputSchema: live2dLayerDocumentStateSchema,
      parametersJson: toolParameters(
        {
          documentId: { type: 'string' },
          psdAssetId: { type: 'string' }
        },
        ['documentId', 'psdAssetId']
      ),
      sideEffect: 'read',
      approval: 'never',
      scope: layersImportScope(input),
      timeoutMs: IMPORT_TIMEOUT_MS,
      maxOutputBytes: IMPORT_MAX_OUTPUT_BYTES,
      concurrency: 'safe'
    },
    async (value, context) =>
      (await input.importPsd(value, {
        runId: context.runId,
        signal: context.signal
      })) as unknown as Live2DLayerDocumentState
  )
  // 发起运行即授权：远程分解不再逐次审批，失败由运行终态与错误码表达。
  const decompose = defineTool(
    {
      id: LAYERS_DECOMPOSE_TOOL_ID,
      version: LAYERS_TOOL_VERSION,
      description: '调用外部 See-through 分解接受的分层用立绘并登记返回的 PSD。',
      inputSchema: layersDecomposeInputSchema,
      outputSchema: live2dLayerDecompositionSchema,
      parametersJson: toolParameters(
        {
          documentId: { type: 'string' },
          preparationDocumentId: { type: 'string' },
          layerReadyArtAssetId: { type: 'string' },
          providerMode: { type: 'string', enum: ['private_worker', 'hf_space'] },
          providerConfig: { type: 'object' },
          parameters: { type: 'object' },
          consentHash: { type: 'string' }
        },
        ['documentId', 'preparationDocumentId', 'layerReadyArtAssetId', 'providerMode']
      ),
      sideEffect: 'external',
      approval: 'never',
      scope: layersDecomposeScope(input),
      timeoutMs: DECOMPOSE_TIMEOUT_MS,
      maxOutputBytes: DECOMPOSE_MAX_OUTPUT_BYTES,
      concurrency: 'exclusive'
    },
    async (value, context) =>
      (await input.decompose(value, {
        runId: context.runId,
        signal: context.signal
      })) as unknown as Live2DLayerDecomposition
  )
  return [importPsd, decompose]
}
