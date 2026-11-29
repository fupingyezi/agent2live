import { LIVE2D_DOCUMENT_KINDS, type Live2DDocumentDto, type Live2DDocumentKind } from '@agent2live/contracts'
import type { AgentDefinition, ToolHandle } from '@agent2live/agent-runtime'
import { live2dLayerDefinitions } from '../agent/definitions/live2d-layers'
import { live2dPreparationDefinitions } from '../agent/definitions/live2d-preparation'
import { AppError } from '../errors'
import type { Live2DDocumentService } from './documents'

export const LIVE2D_DOCUMENT_AGENT_SCOPE = 'live2dDocument'

const SNAPSHOT_SCHEMA_VERSION = 'live2d-document-snapshot/1'

const MAX_REASON_LENGTH = 200

/** 上下文不一致是调用方输入问题：返回稳定的 REQUEST_INVALID，而不是落到 500。 */
function invalidSnapshot(reason: string): AppError {
  return new AppError('REQUEST_INVALID', { reason: reason.slice(0, MAX_REASON_LENGTH) })
}

/**
 * 宿主按 scope 种类注册的扩展单元：definition、工具、快照解析与基底重验同属一个领域，
 * 由统一 Harness 在创建 run 时按 scope.kind 分派，不另建运行时或工具循环。
 */
export interface AgentDomainRegistration {
  scopeKind: string
  definitions: readonly AgentDefinition[]
  tools: readonly ToolHandle[]
  resolveSnapshot(
    scopeId: string,
    context: Record<string, unknown>
  ): Promise<{ snapshot: unknown; baseHashes: Record<string, string> }>
  verifyBase(scopeId: string, recorded: Record<string, string>): Promise<string[]>
}

/** 模型可见的文档快照：三份文档都来自同一版本，且已与存储状态隔离。 */
interface Live2DDocumentSnapshot {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION
  projectVersionId: string
  documentId: string
  documentKind: Live2DDocumentKind
  /** 本次运行审计或读取的主体；来自 run 上下文而不是可被后续编辑改写的文档状态。 */
  subjectAssetId: string | null
  /** 本次运行冻结的 PSD 资产；只有图层导入运行携带。 */
  psdAssetId: string | null
  /** 分解运行冻结的准备文档、已接受立绘与提供方选择；其余运行为 null。 */
  preparationDocumentId: string | null
  layerReadyArtAssetId: string | null
  providerMode: string | null
  consentHash: string | null
  documents: Record<Live2DDocumentKind, Live2DDocumentDto>
}

function requireContextString(context: Record<string, unknown>, key: string): string {
  const value = context[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidSnapshot(`live2d snapshot context ${key} must be a non-empty string`)
  }
  return value
}

/** 主体只由审计运行显式携带；其余运行为 null，出现即校验，避免空串被当作主体。 */
function optionalContextString(context: Record<string, unknown>, key: string): string | null {
  const value = context[key]
  if (value === undefined) return null
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidSnapshot(`live2d snapshot context ${key} must be a non-empty string`)
  }
  return value
}

/** 分解上下文由调用方决定是否携带；显式 null 表示本条运行不适用，空串仍视为输入错误。 */
function nullableContextString(context: Record<string, unknown>, key: string): string | null {
  const value = context[key]
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidSnapshot(`live2d snapshot context ${key} must be a non-empty string`)
  }
  return value
}

function requireDocumentKind(value: unknown): Live2DDocumentKind {
  if (typeof value !== 'string' || !LIVE2D_DOCUMENT_KINDS.includes(value as Live2DDocumentKind)) {
    throw invalidSnapshot(
      `live2d snapshot context documentKind must be one of ${LIVE2D_DOCUMENT_KINDS.join(', ')}`
    )
  }
  return value as Live2DDocumentKind
}

/**
 * Live2D 文档领域：scope 是单个文档，快照固定同一版本的准备、图层与绑定三份文档。
 * 上下文声明的文档、种类与版本必须与数据库当前行一致，基底 hash 只由服务端读取。
 */
export function createLive2DHostDomain(input: {
  documents: Live2DDocumentService
  tools?: readonly ToolHandle[]
}): AgentDomainRegistration {
  const { documents } = input

  function contentHashOf(documentId: string): string | null {
    try {
      return documents.get(documentId).contentHash
    } catch {
      return null
    }
  }

  return {
    scopeKind: LIVE2D_DOCUMENT_AGENT_SCOPE,
    definitions: [...live2dPreparationDefinitions, ...live2dLayerDefinitions],
    tools: input.tools ?? [],
    async resolveSnapshot(scopeId, context) {
      const documentId = requireContextString(context, 'documentId')
      if (documentId !== scopeId) {
        throw invalidSnapshot(
          `live2d snapshot context documentId ${documentId} does not match scope ${scopeId}`
        )
      }
      const documentKind = requireDocumentKind(context.documentKind)
      const projectVersionId = requireContextString(context, 'projectVersionId')
      const subjectAssetId = optionalContextString(context, 'subjectAssetId')
      const psdAssetId = optionalContextString(context, 'psdAssetId')
      const preparationDocumentId = nullableContextString(context, 'preparationDocumentId')
      const layerReadyArtAssetId = nullableContextString(context, 'layerReadyArtAssetId')
      const providerMode = nullableContextString(context, 'providerMode')
      const consentHash = nullableContextString(context, 'consentHash')
      const current = documents.get(scopeId)
      if (current.kind !== documentKind) {
        throw invalidSnapshot(
          `live2d snapshot context documentKind ${documentKind} does not match document kind ${current.kind}`
        )
      }
      if (current.live2dProjectVersionId !== projectVersionId) {
        throw invalidSnapshot(
          `live2d snapshot context projectVersionId ${projectVersionId} does not match document version ${current.live2dProjectVersionId}`
        )
      }
      const byKind = new Map(
        documents.listVersionDocuments(projectVersionId).map((document) => [document.kind, document])
      )
      const preparation = byKind.get('preparation')
      const layers = byKind.get('layers')
      const rig = byKind.get('rig')
      if (!preparation || !layers || !rig) {
        const missing = LIVE2D_DOCUMENT_KINDS.filter((kind) => !byKind.has(kind))
        throw invalidSnapshot(
          `live2d snapshot version ${projectVersionId} is missing documents: ${missing.join(', ')}`
        )
      }
      const snapshot: Live2DDocumentSnapshot = {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        projectVersionId,
        documentId: current.id,
        documentKind: current.kind,
        subjectAssetId,
        psdAssetId,
        preparationDocumentId,
        layerReadyArtAssetId,
        providerMode,
        consentHash,
        documents: { preparation, layers, rig }
      }
      return {
        // 投影与工具都不能改写存储中的文档：快照与 DTO 状态再做一次深拷贝。
        snapshot: structuredClone(snapshot),
        baseHashes: { [LIVE2D_DOCUMENT_AGENT_SCOPE]: current.contentHash }
      }
    },
    async verifyBase(scopeId, recorded) {
      const changed = new Set<string>()
      const currentHash = contentHashOf(scopeId)
      if (currentHash === null || recorded[LIVE2D_DOCUMENT_AGENT_SCOPE] !== currentHash) {
        changed.add(scopeId)
      }
      // 记录键只认 LIVE2D_DOCUMENT_AGENT_SCOPE 和文档 id：任何新增的基底键都必须在这里显式解析，
      // 未识别的键按文档 id 比对并因文档缺失计为变更，保证 fail closed 而不是被静默忽略。
      for (const [documentId, hash] of Object.entries(recorded)) {
        if (documentId === LIVE2D_DOCUMENT_AGENT_SCOPE) continue
        if (contentHashOf(documentId) !== hash) changed.add(documentId)
      }
      return [...changed]
    }
  }
}
