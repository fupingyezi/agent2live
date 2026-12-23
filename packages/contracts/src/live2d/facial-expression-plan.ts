import { z } from 'zod'
import type { BoardReferenceAsset } from './live2d-preparation'
import type { TargetRequirements } from './live2d-preparation'

export const FACIAL_EXPRESSION_PLAN_VERSION = 'facial-expression-plan/1' as const

export const FACIAL_EXPRESSION_PLAN_MAX_ITEMS = 32

export const FACIAL_EXPRESSION_ACTION_SCOPES = [
  'none',
  'eyes',
  'eye_left',
  'eye_right',
  'mouth',
  'unspecified'
] as const

export type FacialExpressionActionScope = (typeof FACIAL_EXPRESSION_ACTION_SCOPES)[number]

export interface FacialExpressionActionDefinition {
  key: string
  label: string
  scope: FacialExpressionActionScope
  aliases: readonly string[]
  default: boolean
}

/** 脸部动作目录是角色板与工作台共用的稳定键、中文名与别名来源。 */
export const FACIAL_EXPRESSION_ACTION_CATALOG = {
  default: {
    key: 'default',
    label: '默认',
    scope: 'none',
    aliases: ['默认', 'default', '中性'],
    default: false
  },
  'eyes.closed': {
    key: 'eyes.closed',
    label: '闭眼',
    scope: 'eyes',
    aliases: ['闭眼', '闭双眼', '双眼闭合', 'blink', 'closed_eyes', '闭目'],
    default: true
  },
  'mouth.open': {
    key: 'mouth.open',
    label: '张嘴',
    scope: 'mouth',
    aliases: ['张嘴', '张口', '开口', 'open_mouth'],
    default: true
  },
  'eyes.open': {
    key: 'eyes.open',
    label: '睁眼',
    scope: 'eyes',
    aliases: ['睁眼', '开眼', '睁双眼', 'open_eyes'],
    default: false
  },
  'mouth.closed': {
    key: 'mouth.closed',
    label: '闭嘴',
    scope: 'mouth',
    aliases: ['闭嘴', '闭口', 'closed_mouth'],
    default: false
  },
  'mouth.smile': {
    key: 'mouth.smile',
    label: '微笑',
    scope: 'mouth',
    aliases: ['微笑', '浅笑', 'smile'],
    default: false
  },
  'eyes.left.closed': {
    key: 'eyes.left.closed',
    label: '左眼闭合',
    scope: 'eye_left',
    aliases: ['左眼闭合', '左眼闭', '左闭眼', 'left_eye_closed'],
    default: false
  },
  'eyes.right.closed': {
    key: 'eyes.right.closed',
    label: '右眼闭合',
    scope: 'eye_right',
    aliases: ['右眼闭合', '右眼闭', '右闭眼', 'right_eye_closed'],
    default: false
  }
} as const satisfies Record<string, FacialExpressionActionDefinition>

export type KnownFacialExpressionActionKey = keyof typeof FACIAL_EXPRESSION_ACTION_CATALOG

const KNOWN_ACTION_ORDER: readonly string[] = [
  'default',
  'eyes.closed',
  'mouth.open',
  'eyes.open',
  'mouth.closed',
  'mouth.smile',
  'eyes.left.closed',
  'eyes.right.closed'
]

export interface NormalizedFacialAction {
  actionKey: string
  label: string
  scope: FacialExpressionActionScope
  custom: boolean
}

function normalizeToken(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '')
}

function stableDigest(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** 未知名称使用稳定持久键，显示名变化不会改变键本身。 */
export function customFacialActionKey(value: string): string {
  return `custom_${stableDigest(normalizeToken(value))}`
}

export function isKnownFacialActionKey(value: string): value is KnownFacialExpressionActionKey {
  return Object.prototype.hasOwnProperty.call(FACIAL_EXPRESSION_ACTION_CATALOG, value)
}

export function normalizeFacialActionName(value: string): NormalizedFacialAction | null {
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  const token = normalizeToken(trimmed)
  for (const definition of Object.values(FACIAL_EXPRESSION_ACTION_CATALOG)) {
    if (definition.key === 'default') continue
    if (definition.key.toLowerCase() === token || definition.label === trimmed) {
      return {
        actionKey: definition.key,
        label: definition.label,
        scope: definition.scope,
        custom: false
      }
    }
    if (definition.aliases.some((alias) => normalizeToken(alias) === token)) {
      return {
        actionKey: definition.key,
        label: definition.label,
        scope: definition.scope,
        custom: false
      }
    }
  }
  return {
    actionKey: customFacialActionKey(trimmed),
    label: trimmed,
    scope: 'unspecified',
    custom: true
  }
}

export const FACIAL_EXPRESSION_BASE_POSE_VALUES = ['open', 'closed', 'unknown'] as const

export const facialExpressionBasePoseSchema = z
  .object({
    eyes: z.enum(FACIAL_EXPRESSION_BASE_POSE_VALUES).default('unknown'),
    mouth: z.enum(['closed', 'open', 'unknown']).default('unknown')
  })
  .strict()

export type FacialExpressionBasePose = z.infer<typeof facialExpressionBasePoseSchema>

export const FACIAL_EXPRESSION_PLAN_SOURCES = [
  'default',
  'target',
  'explicit',
  'base_pose',
  'reference',
  'confirmed_state'
] as const

export type FacialExpressionPlanSource = (typeof FACIAL_EXPRESSION_PLAN_SOURCES)[number]

export const FACIAL_EXPRESSION_PLAN_PROGRESS = [
  'pending',
  'present',
  'needs_repair',
  'needs_confirmation',
  'skipped'
] as const

export type FacialExpressionPlanProgress = (typeof FACIAL_EXPRESSION_PLAN_PROGRESS)[number]

export const facialExpressionPlanItemSchema = z
  .object({
    actionKey: z.string().min(1).max(64),
    label: z.string().min(1).max(80),
    scope: z.enum(FACIAL_EXPRESSION_ACTION_SCOPES),
    required: z.boolean(),
    source: z.enum(FACIAL_EXPRESSION_PLAN_SOURCES),
    progress: z.enum(FACIAL_EXPRESSION_PLAN_PROGRESS),
    custom: z.boolean(),
    skipReason: z.string().min(1).max(200).nullable(),
    reason: z.string().min(1).max(200).nullable(),
    referenceAssetIds: z.array(z.string().min(1).max(64)).max(64)
  })
  .strict()

export type FacialExpressionPlanItem = z.infer<typeof facialExpressionPlanItemSchema>

export const facialExpressionPlanSchema = z
  .object({
    schemaVersion: z.literal(FACIAL_EXPRESSION_PLAN_VERSION),
    planVersion: z.string().min(1).max(64),
    entry: z.enum(['board', 'layers']),
    basePose: facialExpressionBasePoseSchema,
    items: z.array(facialExpressionPlanItemSchema).max(64)
  })
  .strict()

export type FacialExpressionPlan = z.infer<typeof facialExpressionPlanSchema>

export interface FacialExpressionPlanConfirmedState {
  id: string
  label: string
  showLayerIds?: readonly string[] | undefined
  hideLayerIds?: readonly string[] | undefined
}

export interface FacialExpressionPlanInput {
  entry: 'board' | 'layers'
  target?: Pick<TargetRequirements, 'expressions' | 'mouthShapes'> | null
  explicitActions?: readonly string[] | undefined
  /** 为 true 时计划只包含显式列出的动作，用于单项重试。 */
  onlyExplicitActions?: boolean | undefined
  basePose?: Partial<FacialExpressionBasePose> | null | undefined
  confirmedStates?: readonly FacialExpressionPlanConfirmedState[] | undefined
  references?:
    | readonly Pick<BoardReferenceAsset, 'assetId' | 'role' | 'label' | 'expressionKey'>[]
    | undefined
}

type MutablePlanItem = FacialExpressionPlanItem

const MOUTH_SKIPPED_REASON = '已按项目设置跳过张嘴'

const POSE_UNKNOWN_REASON = '基础姿态待确认'

const REPAIR_REASON = '已有状态缺少隐藏图层'

const CUSTOM_SCOPE_REASON = '需指定范围'

function createItem(
  actionKey: string,
  label: string,
  scope: FacialExpressionActionScope,
  source: FacialExpressionPlanSource,
  overrides: Partial<MutablePlanItem> = {}
): MutablePlanItem {
  return {
    actionKey,
    label,
    scope,
    required: overrides.required ?? false,
    source: overrides.source ?? source,
    progress: overrides.progress ?? 'pending',
    custom: overrides.custom ?? false,
    skipReason: overrides.skipReason ?? null,
    reason: overrides.reason ?? null,
    referenceAssetIds: overrides.referenceAssetIds ?? []
  }
}

function appendReference(item: MutablePlanItem, assetId: string): void {
  if (!item.referenceAssetIds.includes(assetId)) item.referenceAssetIds.push(assetId)
}

function knownActionKeyOf(value: string): KnownFacialExpressionActionKey | null {
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (isKnownFacialActionKey(trimmed) && trimmed !== 'default') return trimmed
  const normalized = normalizeFacialActionName(trimmed)
  if (normalized !== null && !normalized.custom && normalized.actionKey !== 'default') {
    return normalized.actionKey as KnownFacialExpressionActionKey
  }
  return null
}

/** 动作清单按默认动作、项目目标、显式要求、姿态补齐、参考与已有状态核验的顺序合并去重。 */
export function buildFacialExpressionPlan(input: FacialExpressionPlanInput): FacialExpressionPlan {
  const items = new Map<string, MutablePlanItem>()
  const basePose = facialExpressionBasePoseSchema.parse({
    eyes: input.basePose?.eyes ?? 'unknown',
    mouth: input.basePose?.mouth ?? 'unknown'
  })

  items.set(
    'default',
    createItem('default', FACIAL_EXPRESSION_ACTION_CATALOG.default.label, 'none', 'default', {
      required: true,
      progress: 'present'
    })
  )

  const onlyExplicit = input.onlyExplicitActions === true
  const mouthDisabled = input.target?.mouthShapes === 'none'
  if (!onlyExplicit) {
    items.set(
      'eyes.closed',
      createItem('eyes.closed', FACIAL_EXPRESSION_ACTION_CATALOG['eyes.closed'].label, 'eyes', 'default', {
        required: true
      })
    )
    items.set(
      'mouth.open',
      createItem(
        'mouth.open',
        FACIAL_EXPRESSION_ACTION_CATALOG['mouth.open'].label,
        'mouth',
        'default',
        mouthDisabled
          ? { required: false, progress: 'skipped', skipReason: MOUTH_SKIPPED_REASON }
          : { required: true }
      )
    )
  }

  for (const raw of onlyExplicit ? [] : (input.target?.expressions ?? [])) {
    const normalized = normalizeFacialActionName(raw)
    if (normalized === null) continue
    const existing = items.get(normalized.actionKey)
    if (existing !== undefined) {
      if (existing.source === 'default') existing.required = true
      continue
    }
    if (normalized.custom) {
      items.set(
        normalized.actionKey,
        createItem(normalized.actionKey, normalized.label, normalized.scope, 'target', {
          required: true,
          progress: 'needs_confirmation',
          custom: true,
          reason: CUSTOM_SCOPE_REASON
        })
      )
      continue
    }
    items.set(
      normalized.actionKey,
      createItem(normalized.actionKey, normalized.label, normalized.scope, 'target', { required: true })
    )
  }

  for (const raw of input.explicitActions ?? []) {
    const normalized = normalizeFacialActionName(raw)
    if (normalized === null || normalized.actionKey === 'default') continue
    const existing = items.get(normalized.actionKey)
    if (existing !== undefined) {
      if (existing.source !== 'confirmed_state') existing.source = 'explicit'
      existing.required = true
      if (existing.progress === 'skipped') {
        existing.progress = 'pending'
        existing.skipReason = null
      }
      if (
        !normalized.custom &&
        existing.progress === 'needs_confirmation' &&
        existing.reason === CUSTOM_SCOPE_REASON
      ) {
        existing.progress = 'pending'
        existing.reason = null
      }
      continue
    }
    items.set(
      normalized.actionKey,
      normalized.custom
        ? createItem(normalized.actionKey, normalized.label, normalized.scope, 'explicit', {
            required: true,
            progress: 'needs_confirmation',
            custom: true,
            reason: CUSTOM_SCOPE_REASON
          })
        : createItem(normalized.actionKey, normalized.label, normalized.scope, 'explicit', { required: true })
    )
  }

  if (onlyExplicit) {
    // 单项重试不做姿态补齐，避免把反向动作或默认动作一起加入计划。
  } else if (basePose.eyes === 'closed') {
    const closed = items.get('eyes.closed')
    if (closed !== undefined) {
      closed.progress = 'present'
      closed.reason = '底图已具备'
      closed.skipReason = null
    }
    const open = items.get('eyes.open')
    if (open === undefined) {
      items.set(
        'eyes.open',
        createItem('eyes.open', FACIAL_EXPRESSION_ACTION_CATALOG['eyes.open'].label, 'eyes', 'base_pose', {
          required: true
        })
      )
    } else {
      open.required = true
      if (open.source !== 'explicit' && open.source !== 'confirmed_state') open.source = 'base_pose'
      if (open.progress === 'skipped') open.progress = 'pending'
    }
  } else if (basePose.eyes === 'unknown') {
    const closed = items.get('eyes.closed')
    if (closed !== undefined && closed.progress === 'pending') {
      closed.reason = POSE_UNKNOWN_REASON
    }
  }

  if (onlyExplicit) {
    // 单项重试同样跳过嘴部姿态补齐。
  } else if (basePose.mouth === 'open') {
    const open = items.get('mouth.open')
    if (open !== undefined && open.progress !== 'skipped') {
      open.progress = 'present'
      open.reason = '底图已具备'
      open.skipReason = null
    }
    if (open?.progress !== 'skipped') {
      const closed = items.get('mouth.closed')
      if (closed === undefined) {
        items.set(
          'mouth.closed',
          createItem(
            'mouth.closed',
            FACIAL_EXPRESSION_ACTION_CATALOG['mouth.closed'].label,
            'mouth',
            'base_pose',
            { required: true }
          )
        )
      } else {
        closed.required = true
        if (closed.source !== 'explicit' && closed.source !== 'confirmed_state') closed.source = 'base_pose'
        if (closed.progress === 'skipped') closed.progress = 'pending'
      }
    }
  } else if (basePose.mouth === 'unknown') {
    const open = items.get('mouth.open')
    if (open !== undefined && open.progress === 'pending') {
      open.reason = POSE_UNKNOWN_REASON
    }
  }

  for (const reference of input.references ?? []) {
    if (reference.role !== 'expression') continue
    const rawName =
      reference.expressionKey ?? reference.label.replace(/^表情参考(?:\s*[·：:\-]\s*)?/u, '').trim()
    const normalized = normalizeFacialActionName(rawName)
    if (normalized === null || normalized.actionKey === 'default') continue
    const existing = items.get(normalized.actionKey)
    if (existing !== undefined) {
      appendReference(existing, reference.assetId)
      continue
    }
    if (onlyExplicit) continue
    const item = normalized.custom
      ? createItem(normalized.actionKey, normalized.label, normalized.scope, 'reference', {
          progress: 'needs_confirmation',
          custom: true,
          reason: CUSTOM_SCOPE_REASON,
          referenceAssetIds: [reference.assetId]
        })
      : createItem(normalized.actionKey, normalized.label, normalized.scope, 'reference', {
          referenceAssetIds: [reference.assetId]
        })
    items.set(normalized.actionKey, item)
  }

  for (const state of input.confirmedStates ?? []) {
    if (state.id.length === 0) continue
    let matched: MutablePlanItem | undefined = items.get(state.id)
    if (matched === undefined) {
      const idKey = knownActionKeyOf(state.id)
      if (idKey !== null) matched = items.get(idKey)
    }
    if (matched === undefined) {
      const normalizedId = normalizeFacialActionName(state.id)
      if (normalizedId !== null) matched = items.get(normalizedId.actionKey)
    }
    if (matched === undefined) {
      const labelKey = knownActionKeyOf(state.label)
      if (labelKey !== null) matched = items.get(labelKey)
    }
    if (matched === undefined) {
      const normalizedLabel = normalizeFacialActionName(state.label)
      if (normalizedLabel !== null) matched = items.get(normalizedLabel.actionKey)
    }
    const complete = (state.hideLayerIds?.length ?? 0) > 0
    if (matched !== undefined) {
      if (matched.actionKey === 'default') continue
      matched.source = 'confirmed_state'
      matched.progress = complete ? 'present' : 'needs_repair'
      matched.reason = complete ? null : REPAIR_REASON
      matched.skipReason = null
      continue
    }
    if (items.has(state.id)) continue
    if (onlyExplicit) continue
    const knownKey = knownActionKeyOf(state.id) ?? knownActionKeyOf(state.label)
    if (knownKey !== null && KNOWN_ACTION_ORDER.includes(knownKey)) continue
    items.set(
      state.id,
      createItem(state.id, state.label, 'unspecified', 'confirmed_state', {
        custom: true,
        progress: complete ? 'present' : 'needs_repair',
        reason: complete ? null : REPAIR_REASON
      })
    )
  }

  const ordered = [...items.values()].sort((left, right) => {
    const leftIndex = KNOWN_ACTION_ORDER.indexOf(left.actionKey)
    const rightIndex = KNOWN_ACTION_ORDER.indexOf(right.actionKey)
    const leftRank = leftIndex === -1 ? KNOWN_ACTION_ORDER.length : leftIndex
    const rightRank = rightIndex === -1 ? KNOWN_ACTION_ORDER.length : rightIndex
    return leftRank - rightRank
  })
  const planVersion = `${FACIAL_EXPRESSION_PLAN_VERSION}:${stableDigest(
    JSON.stringify({ basePose, items: ordered })
  )}`
  return {
    schemaVersion: FACIAL_EXPRESSION_PLAN_VERSION,
    planVersion,
    entry: input.entry,
    basePose,
    items: ordered
  }
}

/** 计划项中仍需本次运行处理的动作键；已具备、已跳过或待确认的项不进入模型待办列表。 */
export function facialPlanPendingItems(plan: FacialExpressionPlan): FacialExpressionPlanItem[] {
  return plan.items.filter((item) => item.actionKey !== 'default' && item.progress === 'pending')
}
