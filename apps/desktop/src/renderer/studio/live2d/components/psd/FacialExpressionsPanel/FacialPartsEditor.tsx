import React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, InlineNotice, Select, Tag, useNotification } from '@agent2live/ui-kit'
import {
  FACIAL_PART_GROUP_IDS,
  type FacialPartGroupId,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { failureText } from '@studio/components'
import { live2dKeys } from '../../../api/keys'
import { saveFacialParts } from '../../../api/mutations'
import { getFacialParts } from '../../../api/queries'
import styles from '../../../views/PsdView/PsdView.module.scss'

const GROUP_LABELS: Record<FacialPartGroupId, string> = {
  'eyes.left': '左眼',
  'eyes.right': '右眼',
  'eyes.shared': '双眼共用',
  mouth: '嘴部'
}

type GroupEdits = Record<FacialPartGroupId, string[]>

function editsFromParts(parts: {
  groups: ReadonlyArray<{ id: FacialPartGroupId; replaceIds: readonly string[] }>
}): GroupEdits {
  const edits: GroupEdits = { 'eyes.left': [], 'eyes.right': [], 'eyes.shared': [], mouth: [] }
  for (const group of parts.groups) edits[group.id] = [...group.replaceIds]
  return edits
}

function editsEqual(left: GroupEdits, right: GroupEdits): boolean {
  return FACIAL_PART_GROUP_IDS.every(
    (groupId) => JSON.stringify(left[groupId]) === JSON.stringify(right[groupId])
  )
}

export interface FacialPartsEditorProps {
  documentId: string
  state: Live2DLayerDocumentState
  busy: boolean
  onPreviewLayers?(layerIds: readonly string[] | null): void
}

/** 脸部部件分组纠错：增减组成员、即时隐藏预览并保存确认。 */
export const FacialPartsEditor: React.FC<FacialPartsEditorProps> = ({
  documentId,
  state,
  busy,
  onPreviewLayers
}) => {
  const queryClient = useQueryClient()
  const { notify } = useNotification()
  const [saving, setSaving] = React.useState(false)
  const [edits, setEdits] = React.useState<GroupEdits | null>(null)
  const [previewGroup, setPreviewGroup] = React.useState<FacialPartGroupId | null>(null)
  const partsQuery = useQuery({
    queryKey: live2dKeys.facialParts(documentId),
    queryFn: ({ signal }) => getFacialParts(documentId, signal)
  })
  const parts = partsQuery.data ?? null
  const baseFingerprint = parts?.parts.baseFingerprint ?? null
  React.useEffect(() => {
    if (partsQuery.data === undefined) return
    setEdits(editsFromParts(partsQuery.data.parts))
    setPreviewGroup(null)
  }, [baseFingerprint, documentId])
  React.useEffect(() => {
    if (previewGroup === null || edits === null) return
    onPreviewLayers?.(edits[previewGroup] ?? [])
  }, [edits, previewGroup, onPreviewLayers])
  React.useEffect(() => {
    return () => {
      onPreviewLayers?.(null)
    }
  }, [onPreviewLayers])
  if (parts === null || edits === null) return null
  const original = editsFromParts(parts.parts)
  const dirtyParts = !editsEqual(edits, original)
  const stateLayerIds = new Set((state.layerStates ?? []).flatMap((layerState) => layerState.showLayerIds))
  const baseLayers = state.items.filter(
    (item) => item.source?.kind !== 'layer_state' && !stateLayerIds.has(item.id)
  )
  const layerName = (layerId: string): string =>
    state.items.find((item) => item.id === layerId)?.name ?? layerId
  const assignedIds = new Set(Object.values(edits).flat())
  const updateEdits = (updater: (current: GroupEdits) => GroupEdits): void => {
    setEdits((current) => (current === null ? current : updater(current)))
  }
  const removeMember = (groupId: FacialPartGroupId, layerId: string): void => {
    updateEdits((current) => ({
      ...current,
      [groupId]: (current[groupId] ?? []).filter((candidate) => candidate !== layerId)
    }))
  }
  const addMember = (groupId: FacialPartGroupId, layerId: string): void => {
    if (layerId.length === 0) return
    updateEdits((current) => {
      const next: GroupEdits = { 'eyes.left': [], 'eyes.right': [], 'eyes.shared': [], mouth: [] }
      for (const key of FACIAL_PART_GROUP_IDS) {
        next[key] = (current[key] ?? []).filter((candidate) => candidate !== layerId)
      }
      next[groupId] = [...next[groupId], layerId]
      return next
    })
  }
  const stopPreview = (): void => {
    setPreviewGroup(null)
    onPreviewLayers?.(null)
  }
  const togglePreview = (groupId: FacialPartGroupId): void => {
    if (previewGroup === groupId) {
      stopPreview()
      return
    }
    setPreviewGroup(groupId)
  }
  const save = async (): Promise<void> => {
    setSaving(true)
    try {
      await saveFacialParts(documentId, {
        groups: FACIAL_PART_GROUP_IDS.map((groupId) => ({ id: groupId, replaceIds: edits[groupId] })),
        expectedFingerprint: parts.parts.baseFingerprint
      })
      stopPreview()
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: live2dKeys.facialParts(documentId) }),
        queryClient.invalidateQueries({ queryKey: live2dKeys.facialExpressionResults(documentId) }),
        queryClient.invalidateQueries({ queryKey: live2dKeys.layerAgentRuns(documentId) })
      ])
      notify({ tone: 'success', title: '部件分组已保存' })
    } catch (error) {
      notify({ tone: 'danger', title: '保存部件分组失败', message: failureText(error) })
    } finally {
      setSaving(false)
    }
  }
  return (
    <section className={styles.facialPanel} data-testid="facial-parts-editor" aria-label="脸部部件分组">
      <header className={styles.candidateHeader}>
        <h3 className={styles.subTitle}>脸部部件分组</h3>
        {parts.saved ? <Tag tone="accent">已确认</Tag> : <Tag>自动识别</Tag>}
      </header>
      {parts.parts.blockers.length > 0 ? (
        <InlineNotice tone="warning">
          {parts.parts.blockers.map((blocker) => blocker.message).join('；')}
        </InlineNotice>
      ) : null}
      {FACIAL_PART_GROUP_IDS.map((groupId) => {
        const members = edits[groupId] ?? []
        const selectable = baseLayers.filter((item) => !assignedIds.has(item.id))
        const group = parts.parts.groups.find((candidate) => candidate.id === groupId)
        return (
          <div key={groupId} className={styles.facialPartGroup} data-testid={`facial-part-group-${groupId}`}>
            <div className={styles.facialPartHeader}>
              <span className={styles.facialPartLabel}>{GROUP_LABELS[groupId]}</span>
              <Tag tone={group?.confirmedSource === 'user' ? 'accent' : 'neutral'}>
                {group?.confirmedSource === 'user' ? '已确认' : '自动'}
              </Tag>
              <Button
                size="sm"
                variant="quiet"
                disabled={busy || saving}
                data-testid={`facial-part-preview-${groupId}`}
                onClick={() => togglePreview(groupId)}
              >
                {previewGroup === groupId ? '结束预览' : '隐藏预览'}
              </Button>
            </div>
            {members.length === 0 ? (
              <p className={styles.candidateSummary}>未分配图层</p>
            ) : (
              <div className={styles.facialPartMembers}>
                {members.map((layerId) => (
                  <span key={layerId} className={styles.facialPartMember}>
                    <span>{layerName(layerId)}</span>
                    <Button
                      size="sm"
                      variant="quiet"
                      aria-label={`移除 ${layerName(layerId)}`}
                      disabled={busy || saving}
                      onClick={() => removeMember(groupId, layerId)}
                    >
                      移除
                    </Button>
                  </span>
                ))}
              </div>
            )}
            <Select
              size="sm"
              value=""
              disabled={busy || saving || selectable.length === 0}
              aria-label={`添加图层到${GROUP_LABELS[groupId]}`}
              onValueChange={(value) => addMember(groupId, value)}
            >
              <option value="">添加图层</option>
              {selectable.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </Select>
          </div>
        )
      })}
      <div className={styles.candidateActions}>
        <Button
          size="sm"
          variant="primary"
          disabled={busy || saving || !dirtyParts}
          data-testid="facial-parts-save"
          onClick={() => {
            void save()
          }}
        >
          保存分组
        </Button>
      </div>
    </section>
  )
}
