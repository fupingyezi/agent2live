import { LIVE2D_LAYER_DOCUMENT_SCHEMA, live2dLayerDocumentStateSchema } from '@agent2live/contracts'
import type { AgentDefinition } from '@agent2live/agent-runtime'
import { LAYERS_IMPORT_PSD_TOOL_ID, type LayersImportPsdInput } from '../tools/live2d-layers'

export const LIVE2D_LAYERS_IMPORT_PSD_ID = 'live2d.layers.import_psd'

export const LIVE2D_LAYERS_DEFINITION_VERSION = '1.0.0'

export const LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA = LIVE2D_LAYER_DOCUMENT_SCHEMA

export interface Live2DLayersSnapshot {
  schemaVersion: string
  projectVersionId: string
  documentId: string
  documentKind: string
  /** 运行创建时冻结的 PSD 资产；只有图层导入运行携带。 */
  psdAssetId: string | null
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyStringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** 工作流输入只取运行创建时冻结的文档与 PSD 资产，定义本身不携带动态资产 id。 */
export function layersImportPsdInput(snapshot: unknown): LayersImportPsdInput {
  const record = recordOf(snapshot)
  const documentId = record === null ? null : nonEmptyStringOf(record.documentId)
  const psdAssetId = record === null ? null : nonEmptyStringOf(record.psdAssetId)
  if (documentId === null) {
    throw new Error('live2d layers snapshot is missing documentId')
  }
  if (psdAssetId === null) {
    throw new Error('live2d layers snapshot is missing psdAssetId')
  }
  return { documentId, psdAssetId }
}

const IMPORT_PSD_SYSTEM_POLICY =
  'Import the frozen PSD asset into a normalized layer document candidate without editing any stored document.'

/** PSD 导入是单步读取工具：输出即候选，接受仍由用户经编辑运行完成。 */
export const live2dLayerImportPsdDefinition: AgentDefinition = {
  id: LIVE2D_LAYERS_IMPORT_PSD_ID,
  version: LIVE2D_LAYERS_DEFINITION_VERSION,
  executionMode: 'tool_workflow',
  systemPolicy: IMPORT_PSD_SYSTEM_POLICY,
  allowedTools: [LAYERS_IMPORT_PSD_TOOL_ID],
  outputSchema: live2dLayerDocumentStateSchema,
  proposalSchema: LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: {
    maxSteps: 1,
    maxWallTimeMs: 120_000,
    maxToolCalls: 1
  },
  toolWorkflow: [
    {
      toolId: LAYERS_IMPORT_PSD_TOOL_ID,
      inputFromSnapshot: (snapshot) => layersImportPsdInput(snapshot)
    }
  ]
}

export const live2dLayerDefinitions: readonly AgentDefinition[] = [live2dLayerImportPsdDefinition]
