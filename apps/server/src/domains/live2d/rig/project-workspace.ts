import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  createLive2DRigDocumentState,
  sha256Hex,
  live2dRigDocumentStateSchema,
  validateRigDocument,
  type Live2DRigDocumentState,
  type Live2DLayerDocumentState,
  type RigOperation
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import { MeshInspector, bindingRequest } from './mesh-bindings'
import type { Psd2LiveClient } from './psd2live-client'

const list = <T extends z.ZodTypeAny>(item: T) =>
  z
    .object({
      total: z.number(),
      items: z.array(item)
    })
    .refine((group) => group.total === group.items.length, 'PSD2Live returned a truncated project summary')
const overviewSchema = z.object({
  canvas: z.tuple([z.number().positive(), z.number().positive()]),
  parameters: list(z.object({ id: z.string(), min: z.number(), max: z.number(), default: z.number() })),
  layers: list(z.object({ id: z.string(), name: z.string() })),
  deformers: list(z.record(z.string(), z.unknown())),
  physics: list(z.record(z.string(), z.unknown()))
})
type Overview = z.infer<typeof overviewSchema>

// The overview lists generated layers, including derived shapes without a 1:1 PSD
// counterpart. Associate only unambiguous names with the source document.
function projectParts(info: Overview, layers: Live2DLayerDocumentState) {
  const parts: Live2DRigDocumentState['parts'] = []
  for (const item of info.layers.items) {
    const matches = layers.items.filter((layer) => layer.name === item.name)
    if (matches.length !== 1 || item.id.length > 64) continue
    parts.push({ id: item.id, layerIds: [matches[0]!.id], parentId: null })
  }
  return parts
}

export class RigWorkspace {
  constructor(
    private client: Psd2LiveClient,
    private dir: string,
    private signal: AbortSignal
  ) {}

  get inspector() {
    return new MeshInspector(this.client, this.signal)
  }

  async load(bytes: Buffer, archive: boolean) {
    const path = join(this.dir, archive ? 'source.psd2live' : 'source.psd')
    await writeFile(path, bytes, { mode: 0o600 })
    await this.client.importPsd(
      { path, archive, discardUnsaved: false },
      { signal: this.signal, waitTimeoutMs: 180000 }
    )
    return this.overview()
  }

  async overview() {
    return overviewSchema.parse(
      await this.client.workspace('workspace_overview', { limit: 500 }, { signal: this.signal })
    )
  }

  private async write(
    operation: 'workspace_apply_edits' | 'author_axis' | 'project_save_as',
    request: Record<string, unknown>
  ) {
    const { projectId, state } = await this.client.inspectWorkspace({ signal: this.signal })
    if (!projectId)
      throw new AppError('LIVE2D_BINDER_FAILED', { step: 'workspace', reason: 'project_missing' })
    await this.client.workspace(
      operation,
      { ...request, request_id: 'psd2live-' + randomUUID(), project_id: projectId, state },
      { signal: this.signal, timeoutMs: 120000 }
    )
  }

  async apply(operations: readonly RigOperation[]) {
    // All writes are confined to this disposable process. Save only after every edit succeeds.
    await this.inspector.check(operations, false)
    for (const op of operations) await this.applyOne(op)
    await this.inspector.check(operations, true)
    return this.overview()
  }

  private async applyOne(op: RigOperation) {
    if (op.type === 'bind_mesh') {
      await this.write('workspace_apply_edits', bindingRequest(op))
    } else if (op.type === 'translate_axis') {
      await this.write('author_axis', {
        parameter: { id: op.parameterId },
        shapes: [
          {
            value: op.value,
            target: op.target,
            operations: [{ type: 'translate', delta: op.delta }]
          }
        ]
      })
    } else if (op.type === 'add_parameter' || op.type === 'set_parameter') {
      const request = parameterRequest(op)
      await this.write('workspace_apply_edits', {
        edits: [
          {
            operation: op.type === 'add_parameter' ? 'parameter_create' : 'parameter_update',
            request
          }
        ]
      })
    } else {
      throw new AppError('REQUEST_INVALID', { reason: 'unsupported PSD2Live operation: ' + op.type })
    }
  }

  async render(info: Overview, parameters: Record<string, number>): Promise<Buffer> {
    const [width, height] = info.canvas
    const images: Buffer[] = []
    await this.client.workspace(
      'view_render_model',
      {
        viewport: { mode: 'canvas_rect', left: 0, top: 0, width, height },
        target_long_edge: 960,
        parameters
      },
      { signal: this.signal, onImage: (bytes) => images.push(bytes) }
    )
    if (images.length !== 1)
      throw new AppError('LIVE2D_BINDER_FAILED', { step: 'preview', reason: 'missing_render' })
    return images[0]!
  }

  async save(info: Overview, layers: Live2DLayerDocumentState, layerHash: string) {
    const path = join(this.dir, 'candidate.psd2live')
    await this.write('project_save_as', { path })
    const bytes = await readFile(path)
    this.signal.throwIfAborted()
    const sha256 = sha256Hex(bytes)
    const state = live2dRigDocumentStateSchema.parse({
      ...createLive2DRigDocumentState(),
      sourceLayerContentHash: layerHash,
      needsRebind: false,
      psd2live: { sha256, version: this.client.serverInfo().version || 'unknown' },
      parameters: info.parameters.items.map((p) => ({
        id: p.id,
        min: p.min,
        max: p.max,
        defaultValue: p.default
      })),
      parts: projectParts(info, layers),
      deformers: info.deformers.items,
      physics: info.physics.total ? { groups: info.physics.items } : null
    })
    state.validation = validateRigDocument(state, layers.items)
    if (!state.validation.passed)
      throw new AppError('REQUEST_INVALID', { reason: 'invalid PSD2Live project summary' })
    return { state, bytes }
  }
}

function parameterRequest(op: Extract<RigOperation, { type: 'add_parameter' | 'set_parameter' }>) {
  const parameter = op.type === 'add_parameter' ? op.parameter : op
  const request = {
    ...(op.type === 'add_parameter'
      ? { parameter_id: op.parameter.id, name: op.parameter.id }
      : { parameter_id: op.parameterId }),
    ...(parameter.min === undefined ? {} : { min: parameter.min }),
    ...(parameter.max === undefined ? {} : { max: parameter.max }),
    ...(parameter.defaultValue === undefined ? {} : { default: parameter.defaultValue })
  }
  return request
}
