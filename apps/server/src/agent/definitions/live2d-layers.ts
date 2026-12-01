import {
  LIVE2D_LAYER_DECOMPOSITION_SCHEMA,
  LIVE2D_LAYER_DOCUMENT_SCHEMA,
  live2dDecomposeProviderConfigSchema,
  live2dDecomposeParametersSchema,
  live2dDecomposeRunProviderModeSchema,
  live2dLayerDecompositionSchema,
  live2dLayerDocumentStateSchema,
  type Live2DDecomposeParameters,
  type Live2DDecomposeProviderConfig
} from '@agent2live/contracts'
import type { AgentDefinition } from '@agent2live/agent-runtime'
import { live2dLayerAgentDefinitions } from '../../live2d/layers/layer-agent-workflow'
import {
  LAYERS_DECOMPOSE_TOOL_ID,
  LAYERS_IMPORT_PSD_TOOL_ID,
  type LayersDecomposeInput,
  type LayersImportPsdInput
} from '../tools/live2d-layers'

export const LIVE2D_LAYERS_IMPORT_PSD_ID = 'live2d.layers.import_psd'

export const LIVE2D_LAYERS_DECOMPOSE_ID = 'live2d.layers.decompose'

export const LIVE2D_LAYERS_DEFINITION_VERSION = '1.0.0'

export const LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA = LIVE2D_LAYER_DOCUMENT_SCHEMA

export const LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA = LIVE2D_LAYER_DECOMPOSITION_SCHEMA

export interface Live2DLayersSnapshot {
  schemaVersion: string
  projectVersionId: string
  documentId: string
  documentKind: string
  /** 运行创建时冻结的 PSD 资产；只有图层导入运行携带。 */
  psdAssetId: string | null
  /** 运行创建时冻结的准备文档与已接受的分层用立绘；只有分解运行携带。 */
  preparationDocumentId: string | null
  layerReadyArtAssetId: string | null
  providerMode: string | null
  /** 本次运行覆盖的服务地址与钥匙串引用；缺省字段回落到宿主配置。 */
  providerConfig: Live2DDecomposeProviderConfig | null
  /** 运行创建时冻结的分解参数；缺省参数由提供方适配器补齐。 */
  parameters: Live2DDecomposeParameters | null
  consentHash: string | null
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

/**
 * 分解步骤的输入全部来自运行创建时的冻结上下文：准备文档、已接受立绘、提供方模式
 * 与上传授权都不从当前文档状态重新推导，避免运行中途被另一张图替换。
 */
export function layersDecomposeInput(snapshot: unknown): LayersDecomposeInput {
  const record = recordOf(snapshot)
  const documentId = record === null ? null : nonEmptyStringOf(record.documentId)
  const preparationDocumentId = record === null ? null : nonEmptyStringOf(record.preparationDocumentId)
  const layerReadyArtAssetId = record === null ? null : nonEmptyStringOf(record.layerReadyArtAssetId)
  const providerMode = live2dDecomposeRunProviderModeSchema.safeParse(record?.providerMode)
  const rawProviderConfig = record === null ? undefined : record.providerConfig
  const providerConfig =
    rawProviderConfig === undefined || rawProviderConfig === null
      ? null
      : live2dDecomposeProviderConfigSchema.safeParse(rawProviderConfig)
  const rawParameters = record === null ? undefined : record.parameters
  const parameters =
    rawParameters === undefined || rawParameters === null
      ? null
      : live2dDecomposeParametersSchema.safeParse(rawParameters)
  const consentHash = record === null ? null : nonEmptyStringOf(record.consentHash)
  if (documentId === null) {
    throw new Error('live2d layers snapshot is missing documentId')
  }
  if (preparationDocumentId === null) {
    throw new Error('live2d layers snapshot is missing preparationDocumentId')
  }
  if (layerReadyArtAssetId === null) {
    throw new Error('live2d layers snapshot is missing layerReadyArtAssetId')
  }
  if (!providerMode.success) {
    throw new Error('live2d layers snapshot is missing a remote providerMode')
  }
  if (providerConfig !== null && !providerConfig.success) {
    throw new Error('live2d layers snapshot has invalid providerConfig')
  }
  if (parameters !== null && !parameters.success) {
    throw new Error('live2d layers snapshot has invalid decompose parameters')
  }
  return {
    documentId,
    preparationDocumentId,
    layerReadyArtAssetId,
    providerMode: providerMode.data,
    ...(providerConfig === null ? {} : { providerConfig: providerConfig.data }),
    ...(parameters === null ? {} : { parameters: parameters.data }),
    ...(consentHash === null ? {} : { consentHash })
  }
}

const IMPORT_PSD_SYSTEM_POLICY =
  'Import the frozen PSD asset into a normalized layer document candidate without editing any stored document.'

const DECOMPOSE_SYSTEM_POLICY =
  'Decompose the frozen layer-ready artwork into a PSD candidate through the chosen external provider without editing any stored document.'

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
    maxWallTimeMs: 180_000,
    maxToolCalls: 1
  },
  toolWorkflow: [
    {
      toolId: LAYERS_IMPORT_PSD_TOOL_ID,
      inputFromSnapshot: (snapshot) => layersImportPsdInput(snapshot)
    }
  ]
}

/** 远程分解的墙钟覆盖排队与下载；发起运行即授权，没有审批等待窗口。 */
export const live2dLayerDecomposeDefinition: AgentDefinition = {
  id: LIVE2D_LAYERS_DECOMPOSE_ID,
  version: LIVE2D_LAYERS_DEFINITION_VERSION,
  executionMode: 'tool_workflow',
  systemPolicy: DECOMPOSE_SYSTEM_POLICY,
  allowedTools: [LAYERS_DECOMPOSE_TOOL_ID],
  outputSchema: live2dLayerDecompositionSchema,
  proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: {
    maxSteps: 1,
    maxWallTimeMs: 900_000,
    maxToolCalls: 1
  },
  toolWorkflow: [
    {
      toolId: LAYERS_DECOMPOSE_TOOL_ID,
      inputFromSnapshot: (snapshot) => layersDecomposeInput(snapshot)
    }
  ]
}

export const live2dLayerDefinitions: readonly AgentDefinition[] = [
  live2dLayerImportPsdDefinition,
  live2dLayerDecomposeDefinition,
  ...live2dLayerAgentDefinitions
]
