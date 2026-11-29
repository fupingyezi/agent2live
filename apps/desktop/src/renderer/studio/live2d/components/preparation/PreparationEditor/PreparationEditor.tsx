import React from 'react'
import {
  Button,
  Field,
  InlineNotice,
  Select,
  Switch,
  Textarea,
  TextField,
  StatusPill
} from '@agent2live/design-system'
import type { TargetRequirements } from '@agent2live/contracts'
import {
  preparationDirty,
  preparationDraftFromState,
  type PreparationDraft
} from '../../../views/PreparationView/preparation-view'
import styles from '../preparation-components.module.scss'

export interface PreparationEditorProps {
  savedState: Record<string, unknown>
  /** 文档内容 hash：只有已保存内容真正变化时才重建草稿。 */
  savedContentHash: string
  disabled?: boolean
  busy?: boolean
  error?: string | null
  onDirtyChange?: (dirty: boolean) => void
  onSave: (draft: PreparationDraft) => void
}

const BODY_RANGE_LABELS: Record<TargetRequirements['bodyRange'], string> = {
  full_body: '完整全身',
  half_body: '半身',
  bust: '胸像'
}

const MOUTH_SHAPE_LABELS: Record<TargetRequirements['mouthShapes'], string> = {
  none: '不需要口型',
  basic: '基础口型',
  full: '完整口型'
}

const MOTION_RANGE_LABELS: Record<TargetRequirements['motionRange'], string> = {
  low: '小幅动作',
  medium: '中等动作',
  high: '大幅动作'
}

function expressionsOf(value: string): string[] {
  return value
    .split(/[,，、]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, 20)
}

export const PreparationEditor: React.FC<PreparationEditorProps> = ({
  savedState,
  savedContentHash,
  disabled = false,
  busy = false,
  error = null,
  onDirtyChange,
  onSave
}) => {
  const [draft, setDraft] = React.useState<PreparationDraft>(() => preparationDraftFromState(savedState))
  const [draftSourceHash, setDraftSourceHash] = React.useState(savedContentHash)
  const draftRef = React.useRef(draft)
  draftRef.current = draft
  const previousSavedRef = React.useRef(savedState)
  const dirty = preparationDirty(draft, savedState)
  // hash 已变但同步 effect 尚未执行时，草稿仍属于上一份文档；这个窗口内禁止保存旧草稿。
  const stale = draftSourceHash !== savedContentHash

  // 计划生成、候选接受、撤销/重做和外部更新都以新的文档 hash 到达；只有草稿相对上一份
  // 已保存内容仍然干净时才替换为服务端状态，避免把未保存编辑静默覆盖，也避免旧空草稿覆盖新计划。
  React.useEffect(() => {
    const previous = previousSavedRef.current
    previousSavedRef.current = savedState
    setDraftSourceHash(savedContentHash)
    if (!preparationDirty(draftRef.current, previous)) {
      setDraft(preparationDraftFromState(savedState))
    }
  }, [savedContentHash])

  React.useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])

  const updateTarget = (patch: Partial<TargetRequirements>): void => {
    setDraft((current) => ({ ...current, target: { ...current.target, ...patch } }))
  }

  const updateBlock = (id: string, text: string): void => {
    setDraft((current) => ({
      ...current,
      promptBlocks: current.promptBlocks.map((block) => (block.id === id ? { ...block, text } : block))
    }))
  }

  const updateAnchor = (index: number, value: string): void => {
    setDraft((current) => ({
      ...current,
      identityAnchors: current.identityAnchors.map((anchor, candidate) =>
        candidate === index ? value : anchor
      )
    }))
  }

  const updateRule = (index: number, value: string): void => {
    setDraft((current) => ({
      ...current,
      negativeRules: current.negativeRules.map((rule, candidate) => (candidate === index ? value : rule))
    }))
  }

  return (
    <section className={styles.card} aria-label="准备规格编辑" data-testid="preparation-editor">
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>准备规格</h2>
        {dirty ? <StatusPill label="有未保存的修改" tone="warning" /> : null}
      </header>

      {disabled ? <InlineNotice tone="warning">先完成审计决策，才能编辑并生成准备规格。</InlineNotice> : null}
      {error ? <InlineNotice tone="danger">{error}</InlineNotice> : null}

      <fieldset className={styles.fieldGroup} disabled={disabled || busy}>
        <Field label="身体范围">
          <Select
            value={draft.target.bodyRange}
            onValueChange={(value) => updateTarget({ bodyRange: value as TargetRequirements['bodyRange'] })}
          >
            {Object.entries(BODY_RANGE_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="需要双手完整可见">
          <Switch
            checked={draft.target.requireHands}
            onCheckedChange={(checked) => updateTarget({ requireHands: checked })}
          />
        </Field>
        <Field label="需要双脚完整可见">
          <Switch
            checked={draft.target.requireFeet}
            onCheckedChange={(checked) => updateTarget({ requireFeet: checked })}
          />
        </Field>
        <Field label="口型">
          <Select
            value={draft.target.mouthShapes}
            onValueChange={(value) =>
              updateTarget({ mouthShapes: value as TargetRequirements['mouthShapes'] })
            }
          >
            {Object.entries(MOUTH_SHAPE_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="动作幅度">
          <Select
            value={draft.target.motionRange}
            onValueChange={(value) =>
              updateTarget({ motionRange: value as TargetRequirements['motionRange'] })
            }
          >
            {Object.entries(MOTION_RANGE_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="背景策略">
          <Select
            value={draft.target.background}
            onValueChange={(value) => updateTarget({ background: value as TargetRequirements['background'] })}
          >
            <option value="transparent">透明背景</option>
            <option value="solid">纯色背景</option>
          </Select>
        </Field>
        <Field label="表情差分" description="用逗号分隔，最多 20 项。">
          <TextField
            value={draft.target.expressions.join('，')}
            onValueChange={(value) => updateTarget({ expressions: expressionsOf(value) })}
          />
        </Field>
        <Field label="补充说明">
          <Textarea
            rows={2}
            value={draft.target.notes ?? ''}
            onValueChange={(value) => updateTarget({ notes: value })}
          />
        </Field>
      </fieldset>

      <div className={styles.subSection}>
        <h3 className={styles.subTitle}>身份锚点</h3>
        {draft.identityAnchors.map((anchor, index) => (
          <div key={`anchor_${index}`} className={styles.inlineRow}>
            <TextField
              aria-label={`身份锚点 ${index + 1}`}
              value={anchor}
              disabled={disabled || busy}
              onValueChange={(value) => updateAnchor(index, value)}
            />
            <Button
              size="sm"
              variant="quiet"
              aria-label={`移除身份锚点 ${index + 1}`}
              disabled={disabled || busy}
              onClick={() =>
                setDraft((current) => ({
                  ...current,
                  identityAnchors: current.identityAnchors.filter((_, candidate) => candidate !== index)
                }))
              }
            >
              移除
            </Button>
          </div>
        ))}
        <Button
          size="sm"
          variant="secondary"
          disabled={disabled || busy || draft.identityAnchors.length >= 20}
          onClick={() =>
            setDraft((current) => ({ ...current, identityAnchors: [...current.identityAnchors, ''] }))
          }
        >
          添加身份锚点
        </Button>
      </div>

      <div className={styles.subSection}>
        <h3 className={styles.subTitle}>提示块</h3>
        {draft.promptBlocks.length === 0 ? (
          <p className={styles.muted}>生成准备计划后，这里会出现结构化提示块。</p>
        ) : null}
        {draft.promptBlocks.map((block) => (
          <div key={block.id} className={styles.promptBlock}>
            <div className={styles.checkHeader}>
              <span className={styles.checkId}>
                {block.category} · {block.id}
              </span>
              {block.locked ? <StatusPill label="锁定" tone="neutral" /> : null}
            </div>
            {block.locked ? (
              <p className={styles.blockText}>{block.text}</p>
            ) : (
              <Textarea
                aria-label={`${block.id} 提示块`}
                rows={3}
                value={block.text}
                disabled={disabled || busy}
                onValueChange={(value) => updateBlock(block.id, value)}
              />
            )}
          </div>
        ))}
      </div>

      <div className={styles.subSection}>
        <h3 className={styles.subTitle}>负向规则</h3>
        {draft.negativeRules.map((rule, index) => (
          <div key={`rule_${index}`} className={styles.inlineRow}>
            <TextField
              aria-label={`负向规则 ${index + 1}`}
              value={rule}
              disabled={disabled || busy}
              onValueChange={(value) => updateRule(index, value)}
            />
            <Button
              size="sm"
              variant="quiet"
              aria-label={`移除负向规则 ${index + 1}`}
              disabled={disabled || busy}
              onClick={() =>
                setDraft((current) => ({
                  ...current,
                  negativeRules: current.negativeRules.filter((_, candidate) => candidate !== index)
                }))
              }
            >
              移除
            </Button>
          </div>
        ))}
        <Button
          size="sm"
          variant="secondary"
          disabled={disabled || busy || draft.negativeRules.length >= 32}
          onClick={() =>
            setDraft((current) => ({ ...current, negativeRules: [...current.negativeRules, ''] }))
          }
        >
          添加负向规则
        </Button>
      </div>

      <div className={styles.editorActions}>
        <Button
          variant="primary"
          disabled={!dirty || stale || disabled || busy}
          onClick={() => onSave(draft)}
        >
          保存准备规格
        </Button>
      </div>
    </section>
  )
}
