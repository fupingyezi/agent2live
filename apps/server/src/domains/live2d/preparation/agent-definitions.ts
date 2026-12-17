/**
 * 准备阶段的六个定义：计划、审计、立绘生成与角色板提示词。
 * 定义就近放在业务目录，agent/definitions 只保留与具体领域无关的核心定义。
 */
import { z } from 'zod'
import {
  LIVE2D_BOARD_GENERATION_SCHEMA,
  LIVE2D_BOARD_PROMPT_SCHEMA,
  live2dBoardGenerationSchema,
  live2dBoardPromptSchema,
  targetRequirementsSchema,
  visionObservationSchema,
  type Live2DDocumentDto,
  type TargetRequirements
} from '@agent2live/contracts'
import type {
  AgentDefinition,
  AgentOutputGuardInput,
  AgentOutputGuardResult,
  ContextSection,
  SingleAgentDefinition,
  WorkflowAgentDefinition
} from '@agent2live/agent-runtime'
import { normalizeText } from '../../prompt'
import {
  LIVE2D_BOARD_GENERATE_TOOL_ID,
  IMAGE_GENERATE_TOOL_ID,
  IMAGE_INSPECT_TOOL_ID,
  IMAGE_OBSERVE_TOOL_ID,
  readyArtGenerationResultSchema,
  scriptAuditResultSchema
} from './agent-tools'

export const LIVE2D_PREPARATION_AUDIT_SCRIPT_ID = 'live2d.preparation.audit.script'

export const LIVE2D_PREPARATION_AUDIT_MODEL_ID = 'live2d.preparation.audit.model'

export const LIVE2D_PREPARATION_PLAN_ID = 'live2d.preparation.plan'

export const LIVE2D_PREPARATION_READY_ART_ID = 'live2d.preparation.ready_art'

export const LIVE2D_BOARD_PROMPT_AGENT_ID = 'live2d.preparation.board_prompt'

export const LIVE2D_BOARD_GENERATE_AGENT_ID = 'live2d.preparation.board_generate'

export const LIVE2D_PREPARATION_DEFINITION_VERSION = '1.0.0'

export const LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA = 'live2d-preparation-audit/1'

export const LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA = 'live2d-preparation-plan/1'

export const LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA = 'live2d-preparation-ready-art/1'

const NOT_AVAILABLE = '(none)'

const NOT_FROZEN = '(unfrozen)'

/** 领域快照固定同一版本的三份文档；工具输入只从准备文档派生。 */
export interface Live2DPreparationSnapshot {
  schemaVersion: string
  projectVersionId: string
  documentId: string
  documentKind: string
  /** 运行创建时冻结的审计主体；生成运行没有主体，因此允许为 null。 */
  subjectAssetId: string | null
  sourcePromptText?: string | null
  feedback?: string | null
  boardPromptHash?: string | null
  generationSeq?: number | null
  documents: {
    preparation: Live2DDocumentDto
    layers: Live2DDocumentDto
    rig: Live2DDocumentDto
  }
}

/** prompt block 由 id 引用，重复 id 会让锁定约束与候选合并指向不确定的文本。 */
function refineUniquePromptBlockIds(blocks: readonly { id: string }[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>()
  for (const [index, block] of blocks.entries()) {
    if (seen.has(block.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'duplicate prompt block id',
        path: ['promptBlocks', index, 'id']
      })
    }
    seen.add(block.id)
  }
}

export const preparationPlanOutputSchema = z
  .object({
    schemaVersion: z.literal('live2d-preparation-plan/1'),
    target: targetRequirementsSchema,
    identityAnchors: z.array(z.string().min(1).max(200)).max(20),
    promptBlocks: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            category: z.string().min(1).max(40),
            text: z.string().min(1).max(4000),
            locked: z.boolean()
          })
          .strict()
      )
      .max(64),
    negativeRules: z.array(z.string().min(1).max(500)).max(32),
    summary: z.string().max(2000)
  })
  .strict()
  .superRefine((value, ctx) => refineUniquePromptBlockIds(value.promptBlocks, ctx))

export type PreparationPlanOutput = z.infer<typeof preparationPlanOutputSchema>

export interface PreparationAuditScriptInput {
  projectVersionId: string
  subjectAssetId: string
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function stringsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function snapshotOf(value: unknown): Live2DPreparationSnapshot {
  const record = recordOf(value)
  const documents = record === null ? null : recordOf(record.documents)
  if (record === null || documents === null || recordOf(documents.preparation) === null) {
    throw new Error('live2d preparation snapshot is missing documents.preparation')
  }
  return record as unknown as Live2DPreparationSnapshot
}

function projectVersionIdOf(snapshot: Live2DPreparationSnapshot): string {
  const projectVersionId = stringOf(snapshot.projectVersionId)
  if (projectVersionId === null) {
    throw new Error('live2d preparation snapshot is missing projectVersionId')
  }
  return projectVersionId
}

function preparationStateOf(snapshot: unknown): Record<string, unknown> {
  return recordOf(snapshotOf(snapshot).documents.preparation.state) ?? {}
}

/**
 * 工作流输入只取运行创建时冻结的主体，定义本身不携带任何动态资产 id。
 * 文档状态在运行开始后仍可被编辑，因此不能作为审计主体的来源。
 */
export function preparationSubjectAssetId(snapshot: unknown): string {
  const view = snapshotOf(snapshot)
  const subjectAssetId = stringOf(view.subjectAssetId)
  if (subjectAssetId === null) {
    throw new Error('live2d preparation snapshot is missing subjectAssetId')
  }
  return subjectAssetId
}

export function preparationAuditScriptInput(snapshot: unknown): PreparationAuditScriptInput {
  const view = snapshotOf(snapshot)
  return {
    projectVersionId: projectVersionIdOf(view),
    subjectAssetId: preparationSubjectAssetId(view)
  }
}

function targetOf(state: Record<string, unknown>): TargetRequirements | null {
  const parsed = targetRequirementsSchema.safeParse(state.target)
  return parsed.success ? parsed.data : null
}

interface PreparationPlanView {
  planHash: string | null
  identityAnchors: string[]
  summary: string | null
}

function planOf(state: Record<string, unknown>): PreparationPlanView {
  const plan = recordOf(state.plan)
  const anchors = stringsOf(plan?.identityAnchors)
  return {
    planHash: stringOf(plan?.planHash) ?? stringOf(state.planHash),
    identityAnchors: anchors.length > 0 ? anchors : stringsOf(state.identityAnchors),
    summary: stringOf(plan?.summary)
  }
}

function targetLines(target: TargetRequirements): string[] {
  const expressions = target.expressions.map(normalizeText)
  return [
    `bodyRange=${target.bodyRange}`,
    `requireHands=${String(target.requireHands)} requireFeet=${String(target.requireFeet)}`,
    `mouthShapes=${target.mouthShapes} motionRange=${target.motionRange} background=${target.background}`,
    `expressions=${expressions.length > 0 ? expressions.join(', ') : NOT_AVAILABLE}`,
    `notes=${target.notes === undefined ? NOT_AVAILABLE : normalizeText(target.notes)}`
  ]
}

function preparationLines(view: Live2DPreparationSnapshot, state: Record<string, unknown>): string[] {
  return [
    `projectVersionId=${view.projectVersionId}`,
    `documentId=${view.documentId} kind=${view.documentKind}`,
    `subjectAssetId=${stringOf(state.subjectAssetId) ?? NOT_AVAILABLE}`,
    `sourceArtVersionId=${stringOf(state.sourceArtVersionId) ?? NOT_AVAILABLE}`,
    `layerReadyArtAssetId=${stringOf(state.layerReadyArtAssetId) ?? NOT_AVAILABLE}`,
    `characterReferenceBoardAssetId=${stringOf(state.characterReferenceBoardAssetId) ?? NOT_AVAILABLE}`
  ]
}

function targetSection(state: Record<string, unknown>): ContextSection {
  const target = targetOf(state)
  return {
    id: 'target',
    kind: 'summary',
    text: target === null ? NOT_AVAILABLE : targetLines(target).join('\n')
  }
}

function preparationSection(view: Live2DPreparationSnapshot, state: Record<string, unknown>): ContextSection {
  return {
    id: 'preparation',
    kind: 'summary',
    text: preparationLines(view, state).join('\n')
  }
}

function planSection(state: Record<string, unknown>): ContextSection {
  const plan = planOf(state)
  return {
    id: 'plan',
    kind: 'summary',
    text: [
      `planHash=${plan.planHash ?? NOT_FROZEN}`,
      `identityAnchors=${
        plan.identityAnchors.length > 0 ? plan.identityAnchors.map(normalizeText).join(', ') : NOT_AVAILABLE
      }`,
      `planSummary=${plan.summary === null ? NOT_AVAILABLE : normalizeText(plan.summary)}`
    ].join('\n')
  }
}

function subjectSection(assetId: string | null, id = 'subject'): ContextSection {
  if (assetId === null) {
    return { id, kind: 'sampled', text: NOT_AVAILABLE }
  }
  return {
    id,
    kind: 'sampled',
    text: `- assetId=${assetId} role=subject`,
    media: [{ assetId, mimeType: 'image/png' }]
  }
}

function auditProjection(snapshot: unknown): ContextSection[] {
  const view = snapshotOf(snapshot)
  const state = preparationStateOf(view)
  return [
    targetSection(state),
    preparationSection(view, state),
    subjectSection(stringOf(view.subjectAssetId))
  ]
}

function planProjection(snapshot: unknown): ContextSection[] {
  const view = snapshotOf(snapshot)
  const state = preparationStateOf(view)
  return [targetSection(state), preparationSection(view, state)]
}

function readyArtProjection(snapshot: unknown): ContextSection[] {
  const view = snapshotOf(snapshot)
  const state = preparationStateOf(view)
  return [planSection(state), preparationSection(view, state), subjectSection(stringOf(state.subjectAssetId))]
}

function textSection(id: string, text: string | null): ContextSection {
  return {
    id,
    kind: 'summary',
    text: text === null || text.trim().length === 0 ? NOT_AVAILABLE : normalizeText(text)
  }
}

function boardSourceAssetId(view: Live2DPreparationSnapshot, state: Record<string, unknown>): string | null {
  const source = recordOf(state.source)
  return stringOf(view.subjectAssetId) ?? stringOf(source?.assetId) ?? stringOf(state.sourceArtworkAssetId)
}

function boardPromptProjection(snapshot: unknown): ContextSection[] {
  const view = snapshotOf(snapshot)
  const state = preparationStateOf(view)
  const sourceAssetId = boardSourceAssetId(view, state)
  const boardAssetId = stringOf(state.boardArtAssetId)
  const target = targetOf(state)
  const feedback = view.feedback ?? null
  return [
    targetSection(state),
    ...(target === null
      ? [
          {
            id: 'target-missing',
            kind: 'summary' as const,
            text: 'target=(none)：按来源立绘可见身体范围推断 bodyRange，不补造缺失肢体，也不添加目标未要求的表情或口型。'
          }
        ]
      : []),
    preparationSection(view, state),
    textSection('source-prompt', view.sourcePromptText ?? null),
    textSection('current-board-prompt', stringOf(state.boardPrompt)),
    textSection('feedback', feedback),
    {
      id: 'revision',
      kind: 'summary',
      text:
        feedback === null
          ? 'mode=create：没有修改反馈，生成完整的新提示词。'
          : 'mode=revise：按 feedback 修订 current-board-prompt 全文，保留未要求改变的事实。'
    },
    subjectSection(sourceAssetId, 'source-subject'),
    subjectSection(boardAssetId, 'board-subject')
  ]
}

function boardGenerationProjection(snapshot: unknown): ContextSection[] {
  const view = snapshotOf(snapshot)
  const state = preparationStateOf(view)
  return [
    preparationSection(view, state),
    textSection('board-prompt-hash', view.boardPromptHash ?? null),
    subjectSection(boardSourceAssetId(view, state))
  ]
}

const AUDIT_SCRIPT_SYSTEM_POLICY = '在冻结的 Live2D 准备文档上运行确定性适用性检查，不生成额外文本。'

const AUDIT_MODEL_SYSTEM_POLICY = [
  'You review the frozen Live2D preparation artwork and report visual evidence the deterministic checks cannot decide.',
  'Call image.inspect once for the deterministic report.',
  'Call image.observe with the fixed head, hands and feet crops when local visual evidence is needed.',
  'Report only the visual checks you can verify from the single supplied subject image.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-vision-observation/1","checks":[...],"identityAnchors":[...],"summary":"..."}.',
  'Each check uses exactly these keys: id, status, message, confidence, and optional evidence. Status is pass, warning, blocker, or needs_user.',
  'Report checks using only the twelve fixed ids: canvas.bounds, resolution.min, background.separability, color.separation, subject.count, layout.montage, pose.occlusion, body.range, expression.info, text.presence, props.risk, identity.anchors.',
  'Do not repeat an id, and do not report checks absent from the image.',
  'identityAnchors are short visual traits that must survive layer preparation. Never invent traits absent from the image.'
].join('\n')

const PLAN_SYSTEM_POLICY = [
  'You write a strict production specification for a Live2D layer-ready artwork.',
  'Write summary in Simplified Chinese (zh-CN) for the user: 1-2 sentences describing the plan and any constraint that changes the outcome.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-preparation-plan/1","target":{...},"identityAnchors":[...],"promptBlocks":[{"id":"...","category":"...","text":"...","locked":true}],"negativeRules":[...],"summary":"..."}.',
  'Keep the requested target exactly as supplied. Identity anchors and prompt blocks must come from the preparation document and audit evidence.',
  'Negative rules must forbid cropping, merged subjects, occluded limbs, low-contrast color merges, text, montage layouts, and complex props.',
  'Never include markdown fences or commentary outside the JSON object.'
].join('\n')

const READY_ART_SYSTEM_POLICY = [
  'You generate one layer-ready Live2D artwork candidate from a frozen preparation plan.',
  'Call image.generate exactly once with the plan hash from the plan section and count 1. Never request more than one candidate.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-ready-art-generation/1","candidates":[{"assetId":"...","width":0,"height":0}],"providerVersion":"..."}.',
  'The candidates array must contain exactly the single image returned by the tool.',
  'Do not describe the image in prose and do not call any other tool.'
].join('\n')

const BOARD_PROMPT_SYSTEM_POLICY = [
  'You write one complete production prompt for a single-character Live2D reference artwork.',
  'Return ONLY JSON: {"schemaVersion":"live2d-board-prompt/1","prompt":"..."}.',
  'The JSON prompt value must be written entirely in Simplified Chinese (zh-CN). Preserve an original-language proper noun only when the source artwork or source prompt explicitly establishes it.',
  'Use the supplied source artwork and source prompt as the identity authority. Preserve identity anchors such as face shape, eye color, hair style, hairstyle accessories, clothing and palette; do not invent character biography or world settings.',
  'Read the ## target section as hard constraints and reflect every field in the prompt: bodyRange (full_body / half_body / bust), requireHands, requireFeet, expressions, mouthShapes, motionRange, background and notes.',
  'If ## target is (none), infer the body range only from what is visible in the source artwork and never invent missing limbs: state that the framing follows the visible body range of the source artwork.',
  'Composition: describe exactly one character in a neutral front-facing main view, centered and fully inside the frame, with clear limb separation, visible hands/feet when required, and explicit layer-separation cues for hair, face/eyes, mouth, body/clothing and accessories.',
  'Expressions and mouth shapes are part-level semantics on the same single main view (for example eye open/closed, mouth closed/open); describe them as text only. Never request multiple reference images, multiple panels or separate expression sheets.',
  'Background: follow target.background; keep transparent or plainly separable without scenery, props, floor shadows or text, so the character edge and layers can be separated cleanly.',
  'When ## current-board-prompt exists, revise that complete prompt according to ## feedback and preserve unrelated facts. When it is (none), write a new complete prompt from ## target, ## source-prompt and the source artwork.',
  'Prohibitions: no multi-panel sheet, grid, collage, multiple views, multiple characters, text, watermark, signature, logo, complex background, cropped limbs or merged subjects. The generated image must remain one layer-ready main view.',
  'Never return prompt blocks, operations, markdown fences or commentary.'
].join('\n')

const BOARD_PROMPT_FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /多格/,
  /拼版/,
  /拼图/,
  /多视图/,
  /三视图/,
  /四视图/,
  /多角度/,
  /分镜/,
  /角色设定图/,
  /(?:两张|2\s*张)\s*(?:参考|参考图|立绘|图)/,
  /(?:闭眼|张嘴)[^。；\n]{0,12}(?:两张|两版|2\s*张|2\s*版)/,
  /multi[- ]?panel/i,
  /character sheet/i,
  /turnaround/i
]

const NEGATION_WINDOW =
  /(?:不要|不得|禁止|避免|不能|无需|不画|不做|无须|不拆成|不拆为|不是|no\s+|never\s+|without\s+)[^。；\n]{0,12}$/i

function hasUnnegatedMatch(text: string, pattern: RegExp): boolean {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
  for (const match of text.matchAll(global)) {
    const index = match.index ?? 0
    const prefix = text.slice(Math.max(0, index - 24), index)
    if (!NEGATION_WINDOW.test(prefix)) return true
  }
  return false
}

async function boardPromptGuard({ value }: AgentOutputGuardInput): Promise<AgentOutputGuardResult> {
  const parsed = live2dBoardPromptSchema.safeParse(value)
  if (!parsed.success) {
    return {
      ok: false,
      issues: [{ code: 'BOARD_PROMPT_INVALID', path: '$', message: 'prompt must be a non-empty string' }]
    }
  }
  const prompt = parsed.data.prompt.trim()
  const issues: AgentOutputGuardResult['issues'] = []
  if (prompt.length < 40) {
    issues.push({
      code: 'BOARD_PROMPT_TOO_SHORT',
      path: 'prompt',
      message: 'Prompt must be a complete production prompt, not a fragment.'
    })
  }
  if (!/(主视图|正面)/.test(prompt)) {
    issues.push({
      code: 'BOARD_PROMPT_MISSING_VIEW',
      path: 'prompt',
      message: 'Prompt must describe one front-facing main view.'
    })
  }
  if (!/(背景|透明)/.test(prompt)) {
    issues.push({
      code: 'BOARD_PROMPT_MISSING_BACKGROUND',
      path: 'prompt',
      message: 'Prompt must specify a transparent or separable background.'
    })
  }
  for (const pattern of BOARD_PROMPT_FORBIDDEN_PATTERNS) {
    if (hasUnnegatedMatch(prompt, pattern)) {
      issues.push({
        code: 'BOARD_PROMPT_FORBIDDEN_LAYOUT',
        path: 'prompt',
        message: 'Prompt must not request multi-panel, multi-view, multi-image or grid layouts.'
      })
      break
    }
  }
  return { ok: issues.length === 0, issues }
}

/** 脚本审计把来源资产从冻结快照注入唯一的工作流步骤，定义本身不保存动态资产 id。 */
export const live2dPreparationAuditScriptDefinition: WorkflowAgentDefinition = {
  id: LIVE2D_PREPARATION_AUDIT_SCRIPT_ID,
  version: LIVE2D_PREPARATION_DEFINITION_VERSION,
  kind: 'workflow',
  systemPolicy: AUDIT_SCRIPT_SYSTEM_POLICY,
  allowedTools: [IMAGE_INSPECT_TOOL_ID],
  outputSchema: scriptAuditResultSchema,
  proposalSchema: LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: {
    maxWallTimeMs: 120_000
  },
  toolWorkflow: [
    {
      toolId: IMAGE_INSPECT_TOOL_ID,
      inputFromSnapshot: (snapshot) => preparationAuditScriptInput(snapshot)
    }
  ]
}

/** 视觉审计可读取确定性报告与固定身体区域裁剪；生成能力不在白名单内。 */
export const live2dPreparationAuditModelDefinition: SingleAgentDefinition = {
  id: LIVE2D_PREPARATION_AUDIT_MODEL_ID,
  version: LIVE2D_PREPARATION_DEFINITION_VERSION,
  kind: 'single',
  systemPolicy: AUDIT_MODEL_SYSTEM_POLICY,
  allowedTools: [IMAGE_INSPECT_TOOL_ID, IMAGE_OBSERVE_TOOL_ID],
  outputSchema: visionObservationSchema,
  proposalSchema: LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: {
    id: LIVE2D_PREPARATION_AUDIT_MODEL_ID,
    version: LIVE2D_PREPARATION_DEFINITION_VERSION,
    project: ({ snapshot }) => auditProjection(snapshot)
  },
  limits: {
    maxWallTimeMs: 600_000,
    contextBudgetTokens: 64_000
  }
}

/** 规划只输出结构化规格，读取的是目标、准备文档摘要和最近一次审计摘要。 */
export const live2dPreparationPlanDefinition: SingleAgentDefinition = {
  id: LIVE2D_PREPARATION_PLAN_ID,
  version: LIVE2D_PREPARATION_DEFINITION_VERSION,
  kind: 'single',
  systemPolicy: PLAN_SYSTEM_POLICY,
  allowedTools: [],
  outputSchema: preparationPlanOutputSchema,
  proposalSchema: LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: {
    id: LIVE2D_PREPARATION_PLAN_ID,
    version: LIVE2D_PREPARATION_DEFINITION_VERSION,
    project: ({ snapshot }) => planProjection(snapshot)
  },
  limits: {
    maxWallTimeMs: 180_000
  }
}

/** 生成运行只暴露外部生成工具；候选数量与计划 hash 由工具输入约束。 */
export const live2dPreparationReadyArtDefinition: SingleAgentDefinition = {
  id: LIVE2D_PREPARATION_READY_ART_ID,
  version: LIVE2D_PREPARATION_DEFINITION_VERSION,
  kind: 'single',
  systemPolicy: READY_ART_SYSTEM_POLICY,
  allowedTools: [IMAGE_GENERATE_TOOL_ID],
  outputSchema: readyArtGenerationResultSchema,
  proposalSchema: LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: {
    id: LIVE2D_PREPARATION_READY_ART_ID,
    version: LIVE2D_PREPARATION_DEFINITION_VERSION,
    project: ({ snapshot }) => readyArtProjection(snapshot)
  },
  limits: {
    maxWallTimeMs: 900_000,
    approvalTimeoutMs: 600_000
  }
}

/** 提示词 Agent 只返回整段全文，角色板与原提示词都作为身份证据读取。 */
export const live2dBoardPromptDefinition: SingleAgentDefinition = {
  id: LIVE2D_BOARD_PROMPT_AGENT_ID,
  version: LIVE2D_PREPARATION_DEFINITION_VERSION,
  kind: 'single',
  systemPolicy: BOARD_PROMPT_SYSTEM_POLICY,
  allowedTools: [],
  outputSchema: live2dBoardPromptSchema,
  outputGuard: boardPromptGuard,
  proposalSchema: LIVE2D_BOARD_PROMPT_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: {
    id: LIVE2D_BOARD_PROMPT_AGENT_ID,
    version: LIVE2D_PREPARATION_DEFINITION_VERSION,
    project: ({ snapshot }) => boardPromptProjection(snapshot)
  },
  limits: {
    maxWallTimeMs: 300_000,
    contextBudgetTokens: 64_000,
    maxOutputTokens: 8_192
  }
}

/** 生图工作流只执行一次固定工具调用，提示词正文与序号来自冻结快照。 */
export const live2dBoardGenerateDefinition: WorkflowAgentDefinition = {
  id: LIVE2D_BOARD_GENERATE_AGENT_ID,
  version: LIVE2D_PREPARATION_DEFINITION_VERSION,
  kind: 'workflow',
  systemPolicy: 'Generate one single-character Live2D board image from the frozen prompt.',
  allowedTools: [LIVE2D_BOARD_GENERATE_TOOL_ID],
  outputSchema: live2dBoardGenerationSchema,
  proposalSchema: LIVE2D_BOARD_GENERATION_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: {
    id: LIVE2D_BOARD_GENERATE_AGENT_ID,
    version: LIVE2D_PREPARATION_DEFINITION_VERSION,
    project: ({ snapshot }) => boardGenerationProjection(snapshot)
  },
  limits: {
    maxWallTimeMs: 900_000,
    approvalTimeoutMs: 600_000
  },
  toolWorkflow: [
    {
      toolId: LIVE2D_BOARD_GENERATE_TOOL_ID,
      inputFromSnapshot: (snapshot) => {
        const view = recordOf(snapshot)
        const projectVersionId = stringOf(view?.projectVersionId)
        const boardPromptHash = stringOf(view?.boardPromptHash)
        const generationSeq = view?.generationSeq
        const providerConnectionId = stringOf(view?.imageProviderConnectionId)
        const modelId = stringOf(view?.imageModelId)
        const imageSize = stringOf(view?.imageSize)
        if (
          projectVersionId === null ||
          boardPromptHash === null ||
          typeof generationSeq !== 'number' ||
          !Number.isSafeInteger(generationSeq) ||
          generationSeq < 1
        ) {
          throw new Error('live2d board generation snapshot is missing frozen prompt hash or sequence')
        }
        return {
          projectVersionId,
          boardPromptHash,
          generationSeq,
          ...(providerConnectionId === null ? {} : { providerConnectionId }),
          ...(modelId === null ? {} : { modelId }),
          ...(imageSize === null ? {} : { imageSize })
        }
      }
    }
  ]
}

export const live2dPreparationAgentDefinitions: readonly AgentDefinition[] = [
  live2dPreparationAuditScriptDefinition,
  live2dPreparationAuditModelDefinition,
  live2dPreparationPlanDefinition,
  live2dPreparationReadyArtDefinition,
  live2dBoardPromptDefinition,
  live2dBoardGenerateDefinition
]
