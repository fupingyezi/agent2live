import { z } from 'zod'
import type { RigOperation } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { Psd2LiveClient } from './psd2live-client'

const bounds = z.tuple([z.number(), z.number(), z.number(), z.number()])
export const rigMeshSchema = z.object({
  target: z.string(),
  name: z.string(),
  layerId: z.string().optional(),
  parent: z.string().nullable(),
  bounds: bounds.optional()
})
export type RigMesh = z.infer<typeof rigMeshSchema>
type Binding = Extract<RigOperation, { type: 'bind_mesh' }>

const pageSchema = z.object({
  total: z.number().int().nonnegative(),
  items: z.array(z.unknown()).max(64),
  next: z.number().int().positive().optional()
})
const rowSchema = z.object({
  target: z.string(),
  name: z.string(),
  parentId: z.string().nullable(),
  layerId: z.string().optional()
})
const layerSchema = z.object({ id: z.string(), bounds })

function invalid(reason: string) {
  return new AppError('REQUEST_INVALID', { reason })
}

export function bindingIssue(operations: readonly RigOperation[], meshes: readonly RigMesh[]) {
  const seen = new Set<string>()
  const current = new Map(meshes.map((mesh) => [mesh.target, mesh.parent]))
  for (const op of operations) {
    if (op.type !== 'bind_mesh') continue
    for (const target of op.targets) {
      if (!current.has(target)) return 'Unknown mesh: ' + target
      if (seen.has(target)) return 'Duplicate mesh binding: ' + target
      if (current.get(target) === op.parent) return 'Mesh already bound to this parent: ' + target
      seen.add(target)
    }
  }
  return null
}

export function bindingRequest(op: Binding) {
  return {
    edits: [
      {
        operation: 'object_edit_appearance',
        request: {
          edits: op.targets.map((target) => ({
            action: 'bind',
            kind: 'mesh',
            id: target.slice(5),
            parent_id: op.parent.slice(op.parent.indexOf(':') + 1),
            space: 'canvas'
          }))
        }
      }
    ]
  }
}

type Axis = { id: string; default: number; min: number; max: number }

function keyedPose(raw: unknown, parameters: readonly Axis[]) {
  const axes = z.record(z.string(), z.array(z.number())).optional().parse(raw)
  for (const [id, keys] of Object.entries(axes ?? {})) {
    const parameter = parameters.find((p) => p.id === id)
    if (!parameter) continue
    const key = keys.find((v) => v !== parameter.default && v >= parameter.min && v <= parameter.max)
    if (key !== undefined) return { id, key }
  }
  return null
}

// Inspect the saved project, including generated meshes that have no corresponding PSD layer.
export class MeshInspector {
  constructor(
    private client: Psd2LiveClient,
    private signal: AbortSignal
  ) {}

  private async inspect(request: Record<string, unknown>) {
    return this.client.callTool('workspace_inspect', { request }, { signal: this.signal })
  }

  private async rows(scope: 'objects' | 'layers') {
    const rows: unknown[] = []
    for (let offset = 0; offset < 4096; ) {
      const page = pageSchema.parse(await this.inspect({ scope, offset, limit: 64 }))
      rows.push(...page.items)
      if (rows.length === page.total) return rows
      if (!page.next || page.next !== rows.length || page.next <= offset) break
      offset = page.next
    }
    throw invalid('Incomplete PSD2Live object list')
  }

  async meshes(withBounds = false): Promise<RigMesh[]> {
    const objects = z.array(rowSchema).parse(await this.rows('objects'))
    const parents = new Map<string, string>()
    for (const { target } of objects) {
      if (/^(warp|rotation):/.test(target)) parents.set(target.slice(target.indexOf(':') + 1), target)
    }
    const layers = withBounds ? z.array(layerSchema).parse(await this.rows('layers')) : []
    const rectangles = new Map(layers.map((l) => [l.id, l.bounds]))
    return objects
      .filter((o) => o.target.startsWith('mesh:'))
      .map(({ target, name, layerId, parentId }) => ({
        target,
        name,
        ...(layerId ? { layerId, bounds: rectangles.get(layerId) } : {}),
        parent: parentId ? (parents.get(parentId) ?? null) : null
      }))
  }

  async check(operations: readonly RigOperation[], after: boolean) {
    const bindings = operations.filter((op) => op.type === 'bind_mesh')
    if (!bindings.length) return
    const meshes = await this.meshes()
    if (!after) {
      const issue = bindingIssue(bindings, meshes)
      if (issue) throw invalid(issue)
      return
    }
    for (const op of bindings) {
      if (op.targets.some((target) => !meshes.some((m) => m.target === target && m.parent === op.parent)))
        throw new AppError('LIVE2D_BINDER_FAILED', { step: 'bind', reason: 'mesh_parent_mismatch' })
    }
  }

  async poses(operations: readonly RigOperation[], parameters: readonly Axis[]) {
    const poses: Record<string, number>[] = []
    const parents = new Set(operations.filter((op) => op.type === 'bind_mesh').map((op) => op.parent))
    for (const op of operations) {
      if (op.type === 'translate_axis' && !poses.some((p) => p[op.parameterId] === op.value))
        poses.push({ [op.parameterId]: op.value })
    }
    if (!parents.size) return poses.length ? poses : [{}]
    // A bind preserves rest placement. Compare existing keyed motion as well.
    for (const target of parents) {
      if (poses.length >= 4) break
      const pose = keyedPose((await this.inspect({ target }))['axes'], parameters)
      if (pose && !poses.some((p) => p[pose.id] === pose.key)) poses.push({ [pose.id]: pose.key })
    }
    return poses.length < 4 ? [{}, ...poses] : poses
  }
}
