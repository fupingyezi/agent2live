import type { Live2DLayerRole } from '@agent2live/contracts'

/**
 * 手工图层文档写入要求完整合法状态；测试用这份最小文档承载必需的四个角色，
 * 需要区分内容时只替换顶层字段或 items 即可。
 */
export function validLayerDocumentState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const roles: Live2DLayerRole[] = ['body', 'face', 'eyes', 'mouth']
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 64,
    height: 64,
    bindingReadyPsdAssetId: 'psd_asset',
    previewSpace: 'document',
    layerStates: [],
    items: roles.map((role) => ({
      id: `l_${role}`,
      name: role,
      role,
      bbox: [0, 0, 64, 64],
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      previewAssetId: `preview_${role}`,
      locked: false
    })),
    validation: { passed: true, blockers: [], warnings: [] },
    ...overrides
  }
}
