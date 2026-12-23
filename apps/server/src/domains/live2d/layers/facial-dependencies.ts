import type Database from 'better-sqlite3'
import {
  facialPartConfirmationSchema,
  hashCanonical,
  type FacialPartConfirmation,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { facialBaseLayersFingerprint } from './facial-parts'

export interface SavedFacialGroups {
  confirmation: FacialPartConfirmation
  baseFingerprint: string
  rowVersion: number
}

/** 已保存的分组确认只在基础图层结构未变时生效。 */
export function readSavedFacialGroups(db: Database.Database, documentId: string): SavedFacialGroups | null {
  const row = db
    .prepare(
      `select groups_json, protected_ids_json, unresolved_ids_json, base_fingerprint, row_version
       from live2d_facial_part_groups where document_id = ?`
    )
    .get(documentId) as
    | {
        groups_json: string
        protected_ids_json: string | null
        unresolved_ids_json: string | null
        base_fingerprint: string
        row_version: number
      }
    | undefined
  if (row === undefined) return null
  try {
    const parsed = facialPartConfirmationSchema.safeParse({
      groups: JSON.parse(row.groups_json) as unknown,
      ...(row.protected_ids_json === null
        ? {}
        : { protectedIds: JSON.parse(row.protected_ids_json) as unknown }),
      ...(row.unresolved_ids_json === null
        ? {}
        : { unresolvedIds: JSON.parse(row.unresolved_ids_json) as unknown })
    })
    if (!parsed.success) return null
    return {
      confirmation: parsed.data,
      baseFingerprint: row.base_fingerprint,
      rowVersion: row.row_version
    }
  } catch {
    return null
  }
}

export function confirmationForState(
  db: Database.Database,
  documentId: string,
  state: Live2DLayerDocumentState
): { confirmation: FacialPartConfirmation; rowVersion: number } | null {
  const saved = readSavedFacialGroups(db, documentId)
  if (saved === null) return null
  if (saved.baseFingerprint !== facialBaseLayersFingerprint(state)) return null
  return { confirmation: saved.confirmation, rowVersion: saved.rowVersion }
}

/** 分组版本只需基础层结构与当前确认行即可同步重算，供候选列表与接受共用。 */
export function facialGroupVersion(state: Live2DLayerDocumentState, saved: SavedFacialGroups | null): string {
  const baseLayers = facialBaseLayersFingerprint(state)
  const validSaved = saved !== null && saved.baseFingerprint === baseLayers ? saved : null
  return hashCanonical({
    baseLayers,
    confirmation:
      validSaved === null
        ? null
        : { rowVersion: validSaved.rowVersion, confirmation: validSaved.confirmation }
  })
}

export interface FacialDependencyInput {
  state: Live2DLayerDocumentState
  assetSha256: (assetId: string) => string | null
  groupVersion: string
}

/** 依赖指纹覆盖画布、非状态层顺序与像素/预览内容标识，以及分组版本。 */
export function facialDependencyFingerprint(input: FacialDependencyInput): string {
  const stateLayerIds = new Set(
    (input.state.layerStates ?? []).flatMap((layerState) => layerState.showLayerIds)
  )
  const layers = input.state.items
    .filter((item) => item.source?.kind !== 'layer_state' && !stateLayerIds.has(item.id))
    .map((item) => ({
      id: item.id,
      bbox: item.bbox,
      visible: item.visible,
      opacity: item.opacity,
      blendMode: item.blendMode,
      locked: item.locked,
      pixel:
        item.pixelAssetId === undefined
          ? null
          : { id: item.pixelAssetId, sha256: input.assetSha256(item.pixelAssetId) },
      preview: { id: item.previewAssetId, sha256: input.assetSha256(item.previewAssetId) }
    }))
  return hashCanonical({
    canvas: { width: input.state.width, height: input.state.height },
    layers,
    groupVersion: input.groupVersion
  })
}

export function assetShaLookup(db: Database.Database): (assetId: string) => string | null {
  const statement = db.prepare('select sha256 from assets where id = ?')
  return (assetId) => {
    const row = statement.get(assetId) as { sha256: string } | undefined
    return row?.sha256 ?? null
  }
}

export interface FacialRunDependency {
  groupVersion: string
  dependencyFingerprint: string
  saved: SavedFacialGroups | null
}

export function facialRunDependency(
  db: Database.Database,
  documentId: string,
  state: Live2DLayerDocumentState
): FacialRunDependency {
  const saved = readSavedFacialGroups(db, documentId)
  const groupVersion = facialGroupVersion(state, saved)
  const dependencyFingerprint = facialDependencyFingerprint({
    state,
    assetSha256: assetShaLookup(db),
    groupVersion
  })
  return { groupVersion, dependencyFingerprint, saved }
}
