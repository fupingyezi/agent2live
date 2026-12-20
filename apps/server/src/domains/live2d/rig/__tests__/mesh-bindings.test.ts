import { describe, expect, it } from 'vitest'
import { MeshInspector, bindingIssue, bindingRequest } from '../mesh-bindings'
import type { RigOperation } from '@agent2live/contracts'
import type { Psd2LiveClient } from '../psd2live-client'

const binding = {
  type: 'bind_mesh',
  targets: ['mesh:case', 'mesh:screen'],
  parent: 'warp:lowerHand'
} satisfies RigOperation
const meshes = binding.targets.map((target) => ({ target, name: target, parent: 'warp:prop' }))

describe('mesh attachments', () => {
  it('binds only the named meshes with canvas coordinates and rejects duplicate, missing or unchanged targets', () => {
    expect(bindingRequest(binding).edits[0]?.request.edits).toEqual(
      ['case', 'screen'].map((id) => ({
        action: 'bind',
        kind: 'mesh',
        id,
        space: 'canvas',
        parent_id: 'lowerHand'
      }))
    )
    expect(bindingIssue([binding], meshes)).toBeNull()
    expect(bindingIssue([binding, binding], meshes)).toContain('Duplicate')
    expect(bindingIssue([binding], meshes.slice(1))).toContain('Unknown')
    expect(bindingIssue([{ ...binding, parent: 'warp:prop' }], meshes)).toContain('already')
  })
  it('resolves parent references across pages and distinguishes similar hands by their bounds', async () => {
    const client = {
      async callTool(_tool: string, args: { request: { scope: string; offset: number } }) {
        const { scope, offset } = args.request
        if (scope === 'layers')
          return {
            total: 2,
            items: [
              { id: 'top', bounds: [0, 1, 10, 11] },
              { id: 'base', bounds: [0, 40, 10, 50] }
            ]
          }
        if (!offset)
          return {
            total: 4,
            next: 2,
            items: ['top', 'base'].map((layerId) => ({
              name: '手',
              layerId,
              target: 'mesh:' + layerId,
              parentId: 'parent-' + layerId
            }))
          }
        return {
          total: 4,
          items: ['top', 'base'].map((id) => ({ name: '垂挂', target: 'warp:parent-' + id, parentId: null }))
        }
      }
    } as unknown as Psd2LiveClient
    const inspector = new MeshInspector(client, new AbortController().signal)
    const hands = await inspector.meshes(true)
    expect(hands[1]).toMatchObject({
      target: 'mesh:base',
      parent: 'warp:parent-base',
      bounds: [0, 40, 10, 50]
    })
    expect(hands[0]?.parent).toBe('warp:parent-top')
  })
})
