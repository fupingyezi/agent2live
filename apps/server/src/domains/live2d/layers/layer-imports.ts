import { hashCanonical, newId } from '@agent2live/contracts'
import type { AgentHarness } from '@agent2live/agent-runtime'
import { LIVE2D_LAYERS_AGENT_DEFINITION_VERSION, LIVE2D_LAYERS_IMPORT_PSD_ID } from './agent-definitions'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import { AppError } from '../../../platform/errors'
import type { RequestIds } from '../../../platform/services/request-ids'
import type { Live2DDocumentService } from '../documents'
import type { Live2DProjectService } from '../projects'
import type { PsdAssetService } from './psd-assets'

export interface PsdImportUpload {
  bytes: Buffer
  originalName: string
}

export interface PsdImportStartResult {
  agentRunId: string
  psdAssetId: string
}

export interface Live2DLayerImportServiceDeps {
  documents: Live2DDocumentService
  projects: Live2DProjectService
  psdAssets: Pick<PsdAssetService, 'get' | 'ingest'>
  agent: Pick<AgentHarness, 'createRun'>
}

function internalIds(): RequestIds {
  return { requestId: newId('request'), traceId: newId('trace') }
}

/**
 * PSD 导入先登记内容寻址的 PSD 资产，再创建共享 Harness 运行；
 * 图层文档在运行的导入工具内直接写入（一条可撤销的手工编辑），这里不等待运行结果。
 */
export class Live2DLayerImportService {
  constructor(private readonly deps: Live2DLayerImportServiceDeps) {}

  async startPsdImport(
    projectVersionId: string,
    input: PsdImportUpload,
    ids: RequestIds = internalIds()
  ): Promise<PsdImportStartResult> {
    const version = this.deps.projects.getVersion(projectVersionId)
    const document = this.layersDocument(version.id)
    const asset = await this.deps.psdAssets.ingest({
      bytes: input.bytes,
      originalName: input.originalName
    })
    const run = await this.deps.agent.createRun({
      definitionId: LIVE2D_LAYERS_IMPORT_PSD_ID,
      definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
      scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: document.id },
      context: {
        projectVersionId: version.id,
        documentId: document.id,
        documentKind: 'layers',
        psdAssetId: asset.id
      },
      provider: null,
      idempotencyKey: `live2d.layers.import-psd:${hashCanonical({
        projectVersionId: version.id,
        documentId: document.id,
        psdAssetId: asset.id,
        requestId: ids.requestId
      }).slice(0, 64)}`
    })
    return { agentRunId: run.id, psdAssetId: asset.id }
  }

  private layersDocument(projectVersionId: string) {
    const document = this.deps.documents
      .listVersionDocuments(projectVersionId)
      .find((candidate) => candidate.kind === 'layers')
    if (document === undefined) {
      throw new AppError('SYS_INTERNAL', { reason: 'layers document is missing' })
    }
    return document
  }
}
