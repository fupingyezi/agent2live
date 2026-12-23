import { openWorkspace, Psd2LiveSessions } from './psd2live-sessions'
import {
  hashCanonical,
  live2dLayerDocumentStateSchema,
  type Live2DRigDocumentState,
  type RigOperation
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { BlobStore } from '../../../platform/services/blobs'
import type { Live2DDocumentService } from '../documents'
import { composeLayerDocumentPsd } from '../layers/compose-psd'
import { boundPsdLayerPixels } from './layer-psd-pixels'
import type { PsdAssetService } from '../layers/psd-assets'
import type { Psd2LiveClient } from './psd2live-client'
import type { RigMesh } from './mesh-bindings'
import { RigWorkspace } from './project-workspace'
import type { BinderWorkerConfig, BinderWorkerLease } from './worker-manager'

export const RIG_PREVIEW_MAX_IMAGES = 8

export const RIG_PREVIEW_MAX_URLS = 8

export interface RigPreviewRenderInput {
  runId: string
  documentId: string
  projectVersionId: string
  state: Live2DRigDocumentState
  operations: readonly RigOperation[]
  /** Tool previews are provisional until the run selects its final operations. */
  previewOnly?: boolean
  signal: AbortSignal
}

/** 预览结果只保留有界资产引用与 URL；图内字节一律先入库再返回 id。 */
export interface RigPreviewRenderResult {
  candidateState?: Live2DRigDocumentState
  beforeAssetIds: string[]
  afterAssetIds: string[]
  previewUrls: string[]
}

export interface RigPreviewAvailability {
  available: boolean
  reason: string | null
}

export interface RigPreviewAdapter {
  requiresProject?: boolean
  releaseRun?(runId: string): Promise<void>
  readMeshes?(hash: string, signal: AbortSignal): Promise<RigMesh[]>
  /** 预览能力由适配器声明；未声明时按可用处理，供测试替身保持兼容。 */
  bind?(projectVersionId: string, layerHash: string, signal: AbortSignal): Promise<Live2DRigDocumentState>
  availability?(state?: Live2DRigDocumentState): Promise<RigPreviewAvailability>
  render(input: RigPreviewRenderInput): Promise<RigPreviewRenderResult>
}

export interface Psd2LiveRigPreviewDeps {
  documents: Pick<Live2DDocumentService, 'listVersionDocuments'>
  psdAssets: Pick<PsdAssetService, 'get' | 'ingest'>
  blobs: Pick<BlobStore, 'openRead' | 'put'>
  assets: Pick<AssetService, 'ingestGenerated' | 'openContent'>
  workers: { ensure(config: BinderWorkerConfig): Promise<BinderWorkerLease> }
  workRoot: string
  connect?: (lease: BinderWorkerLease) => Promise<Psd2LiveClient>
  callTimeoutMs?: number
}

export function createPsd2LiveRuntime(deps: Psd2LiveRigPreviewDeps) {
  const sessions = new Psd2LiveSessions(deps)
  return {
    source: { id: 'psd2live', name: 'PSD2Live', transport: 'http' as const, client: sessions },
    preview: new ProjectPreview(deps, sessions) as RigPreviewAdapter
  }
}

export function createPsd2LiveRigPreview(deps: Psd2LiveRigPreviewDeps) {
  return createPsd2LiveRuntime(deps).preview
}

interface ProjectRender {
  result: RigPreviewRenderResult
  archive: Buffer
}

// Keep exploratory archives out of permanent storage. Evicted previews can be
// rendered again from the frozen project if the run ultimately chooses them.
class PreviewCache {
  private readonly entries = new Map<string, ProjectRender>()
  private readonly maxBytes = 64 * 1024 * 1024

  get(key: string) {
    return this.entries.get(key)
  }

  delete(key: string) {
    this.entries.delete(key)
  }

  put(key: string, value: ProjectRender) {
    if (value.archive.length > this.maxBytes) return
    this.entries.set(key, value)
    let size = 0
    for (const item of this.entries.values()) size += item.archive.length
    for (const [id, item] of this.entries) {
      if (size <= this.maxBytes && this.entries.size <= 32) break
      size -= item.archive.length
      this.entries.delete(id)
    }
  }
}

class ProjectPreview implements RigPreviewAdapter {
  readonly requiresProject = true
  constructor(
    private readonly deps: Psd2LiveRigPreviewDeps,
    private readonly sessions: Psd2LiveSessions
  ) {}
  // Reuse a verified render only for the exact proposal and frozen base of this run.
  private readonly previews = new PreviewCache()
  private readyUntil = 0
  private readonly meshCache = new Map<string, RigMesh[]>()

  private async isolated<T>(
    signal: AbortSignal,
    action: (workspace: RigWorkspace) => Promise<T>
  ): Promise<T> {
    const session = await openWorkspace(this.deps, signal)
    try {
      const { client, dir } = session
      if (
        !['workspace_overview', 'workspace_apply_edits', 'author_axis', 'view', 'project', 'job'].every(
          (name) => client.hasTool(name)
        )
      ) {
        throw new AppError('LIVE2D_BINDER_UNAVAILABLE', { reason: 'tool_missing' })
      }
      await client.inspectWorkspace({ signal })
      this.readyUntil = Date.now() + 60000
      return await action(new RigWorkspace(client, dir, signal))
    } finally {
      await session.close()
    }
  }

  releaseRun(runId: string) {
    return this.sessions.release(runId)
  }

  private layers(versionId: string, hash: string | null) {
    const document = this.deps.documents.listVersionDocuments(versionId).find((d) => d.kind === 'layers')
    if (!document || document.contentHash !== hash)
      throw new AppError('REQUEST_INVALID', { reason: 'layer document changed' })
    return live2dLayerDocumentStateSchema.parse(document.state)
  }

  async availability(state?: Live2DRigDocumentState): Promise<RigPreviewAvailability> {
    if (state && (!state.psd2live || state.needsRebind))
      return { available: false, reason: 'binding_required' }
    try {
      if (Date.now() >= this.readyUntil)
        await this.isolated(AbortSignal.timeout(35000), async () => undefined)
      return { available: true, reason: null }
    } catch (error) {
      return {
        available: false,
        reason:
          error instanceof AppError ? String(error.details['reason'] ?? 'startup_failed') : 'startup_failed'
      }
    }
  }
  async readMeshes(hash: string, signal: AbortSignal) {
    const cached = this.meshCache.get(hash)
    if (cached) return cached
    const result = await this.isolated(signal, async (workspace) => {
      await workspace.load(this.deps.blobs.openRead(hash), true)
      return workspace.inspector.meshes(true)
    })
    if (this.meshCache.size >= 8) this.meshCache.delete(this.meshCache.keys().next().value!)
    this.meshCache.set(hash, result)
    return result
  }

  async bind(versionId: string, hash: string, signal: AbortSignal) {
    const state = this.layers(versionId, hash)
    if (!state.bindingReadyPsdAssetId)
      throw new AppError('LIVE2D_BINDER_UNAVAILABLE', { reason: 'no_binding_ready_psd' })
    const bytes = await composeLayerDocumentPsd(
      {
        assets: this.deps.assets,
        resolveMissingPixels: await boundPsdLayerPixels(this.deps, state, state.bindingReadyPsdAssetId)
      },
      state
    )
    return this.isolated(signal, async (workspace) => {
      const overview = await workspace.load(bytes, false)
      const saved = await workspace.save(overview, state, hash)
      this.deps.blobs.put(saved.bytes)
      return saved.state
    })
  }
  async render(input: RigPreviewRenderInput) {
    const { state, operations, projectVersionId, documentId, runId } = input
    const project = state.psd2live
    const layerHash = state.sourceLayerContentHash
    if (!project || state.needsRebind || !layerHash || !operations.length)
      throw new AppError('LIVE2D_BINDER_UNAVAILABLE', { reason: 'binding_required' })
    const layerState = this.layers(projectVersionId, layerHash)
    input.signal.throwIfAborted()
    const native = operations[0]?.type === 'psd2live_workspace' ? operations[0] : null
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(this.deps.callTimeoutMs ?? 120000)])
    const session = native ? await this.sessions.workspace(runId, project.sha256, signal) : null
    const key = hashCanonical({
      runId,
      documentId,
      layerHash,
      project,
      operations,
      revision: session?.revision ?? null
    })
    const cached = this.previews.get(key)
    const rendered =
      cached ??
      (await this.isolated(signal, async (workspace) => {
        const before = await workspace.load(this.deps.blobs.openRead(project.sha256), true)
        const poses =
          native?.poses ?? (await workspace.inspector.poses(operations, before.parameters.items)).slice(0, 4)
        const beforeImages: Buffer[] = []
        for (const pose of poses) {
          const available = Object.fromEntries(
            Object.entries(pose).filter(([id]) => before.parameters.items.some((p) => p.id === id))
          )
          beforeImages.push(await workspace.render(before, available))
        }
        const edited = session?.workspace ?? workspace
        const after = native ? await edited.overview() : await edited.apply(operations)
        const afterImages: Buffer[] = []
        for (const pose of poses) afterImages.push(await edited.render(after, pose))
        const { state: candidateState, bytes: archive } = await edited.save(after, layerState, layerHash)
        const ingest = async (bytes: Buffer) => {
          const result = await this.deps.assets.ingestGenerated({
            bytes,
            mimeType: 'image/png',
            sourceRef: 'live2d-rig-preview:' + documentId,
            modelRef: 'psd2live-preview@' + project.version
          })
          return result.asset.id
        }
        return {
          archive,
          result: {
            beforeAssetIds: await Promise.all(beforeImages.map(ingest)),
            afterAssetIds: await Promise.all(afterImages.map(ingest)),
            previewUrls: [],
            candidateState
          }
        }
      }))
    signal.throwIfAborted()
    if (input.previewOnly) {
      if (!cached) this.previews.put(key, rendered)
    } else {
      this.deps.blobs.put(rendered.archive)
      this.previews.delete(key)
    }
    return rendered.result
  }
}
