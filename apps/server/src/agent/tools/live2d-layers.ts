import { z } from 'zod'
import { live2dLayerDocumentStateSchema, type Live2DLayerDocumentState } from '@agent2live/contracts'
import { defineTool, type ToolHandle, type ToolScope } from '@agent2live/agent-runtime'
import type { Live2DDocumentService } from '../../live2d/documents'
import type { PsdAssetService } from '../../live2d/layers/psd-assets'

/** 导入回调只拿到运行标识与取消信号；解析器与资产读取由宿主注入。 */
export interface LayerToolContext {
  runId: string
  signal: AbortSignal
}

export const LIVE2D_LAYER_SCOPE_KIND = 'live2dDocument'

export const LAYERS_TOOL_VERSION = '1.0.0'

export const LAYERS_IMPORT_PSD_TOOL_ID = 'layers.import_psd'

const IMPORT_TIMEOUT_MS = 120_000

const IMPORT_MAX_OUTPUT_BYTES = 1024 * 1024

const entityIdSchema = z.string().min(1).max(64)

export const layersImportPsdInputSchema = z
  .object({
    documentId: entityIdSchema,
    psdAssetId: entityIdSchema
  })
  .strict()

export type LayersImportPsdInput = z.infer<typeof layersImportPsdInputSchema>

export type ImportPsdCallback = (
  input: LayersImportPsdInput,
  context: LayerToolContext
) => Record<string, unknown> | Promise<Record<string, unknown>>

export interface LayerToolHandlesInput {
  documents: Pick<Live2DDocumentService, 'get'>
  psdAssets: Pick<PsdAssetService, 'get'>
  importPsd: ImportPsdCallback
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
  return [importPsd]
}
