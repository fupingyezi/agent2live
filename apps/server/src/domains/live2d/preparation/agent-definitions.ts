/**
 * 准备阶段的角色板定义：提示词全文生成与角色板生图工作流。
 * 定义就近放在业务目录，agent/definitions 只保留与具体领域无关的核心定义。
 */
import {
  BOARD_REFERENCE_ASSET_ROLES,
  LIVE2D_BOARD_GENERATION_SCHEMA,
  boardExpressionRetryActionsSchema,
  LIVE2D_BOARD_PROMPT_SCHEMA,
  live2dBoardGenerationSchema,
  live2dBoardPromptSchema,
  targetRequirementsSchema,
  type Live2DDocumentDto,
  type TargetRequirements
} from '@agent2live/contracts'
import {
  type AgentDefinition,
  type AgentOutputGuardInput,
  type AgentOutputGuardResult,
  type ContextSection,
  type SingleAgentDefinition,
  type WorkflowAgentDefinition
} from '@agent2live/agent-runtime'
import { normalizeText } from '../../prompt'
import { parseBoardPromptSections, type BoardReferencePrompt } from '@agent2live/contracts'
import { TOOL_IDS_BY_FEATURE } from '../../../platform/agent/tool-selection'
import { LIVE2D_BOARD_GENERATE_TOOL_ID } from './agent-tools'

export const LIVE2D_BOARD_PROMPT_AGENT_ID = 'live2d.preparation.board_prompt'

export const LIVE2D_BOARD_GENERATE_AGENT_ID = 'live2d.preparation.board_generate'

export const LIVE2D_PREPARATION_DEFINITION_VERSION = '1.0.0'

/** 准备阶段统一授权产物回读与联网查证；文件读写不开放。 */
const PREPARATION_EXTRA_TOOLS = ['artifact.read', ...TOOL_IDS_BY_FEATURE.web] as const

const RESEARCH_APPROVAL_OVERRIDES = {
  'web.search': 'never',
  'web.fetch': 'never'
} as const

const NOT_AVAILABLE = '(none)'

/** 领域快照固定同一版本的三份文档；工具输入只从准备文档派生。 */
export interface Live2DPreparationSnapshot {
  schemaVersion: string
  projectVersionId: string
  documentId: string
  documentKind: string
  /** 运行创建时冻结的来源资产；角色板提示词与生成运行都可携带。 */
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

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function snapshotOf(value: unknown): Live2DPreparationSnapshot {
  const record = recordOf(value)
  const documents = record === null ? null : recordOf(record.documents)
  if (record === null || documents === null || recordOf(documents.preparation) === null) {
    throw new Error('live2d preparation snapshot is missing documents.preparation')
  }
  return record as unknown as Live2DPreparationSnapshot
}

function preparationStateOf(snapshot: unknown): Record<string, unknown> {
  return recordOf(snapshotOf(snapshot).documents.preparation.state) ?? {}
}

function targetOf(state: Record<string, unknown>): TargetRequirements | null {
  const parsed = targetRequirementsSchema.safeParse(state.target)
  return parsed.success ? parsed.data : null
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
    `boardArtAssetId=${stringOf(state.boardArtAssetId) ?? NOT_AVAILABLE}`,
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

const BOARD_PROMPT_SYSTEM_PROMPT = [
  'You write one complete production prompt package for a single-character Live2D reference board.',
  'Return ONLY JSON: {"schemaVersion":"live2d-board-prompt/1","prompt":"..."}.',
  'The JSON prompt value must be written entirely in Simplified Chinese (zh-CN). Preserve an original-language proper noun only when the source artwork or source prompt explicitly establishes it.',
  'Use the supplied source artwork and source prompt as the identity authority. Preserve identity anchors such as face shape, eye color, hair style, hairstyle accessories, clothing and palette; do not invent character biography or world settings.',
  'Read the ## target section as hard constraints and reflect every field in the prompt: bodyRange (full_body / half_body / bust), requireHands, requireFeet, expressions, mouthShapes, motionRange, background and notes.',
  'If ## target is (none), infer the body range only from what is visible in the source artwork and never invent missing limbs: state that the framing follows the visible body range of the source artwork.',
  'Split the prompt value into sections using exact bracketed headings 【...】 separated by blank lines. Required headings: 【主视图】, 【表情参考】 (or one 【表情参考：<expression>】 section per requested expression), 【配色参考】, 【视角参考】, 【局部细节参考】, 【遮挡参考】.',
  'The 【主视图】 section is the layer-ready main image prompt: describe exactly one character in a neutral front-facing main view, centered and fully inside the frame, with clear limb separation, visible hands/feet when required, and explicit layer-separation cues for hair, face/eyes, mouth, body/clothing and accessories. Expressions and mouth shapes are part-level semantics on the same single main view (for example eye open/closed, mouth closed/open); describe them as text only without separate panels or expression sheets. Background: follow target.background; keep transparent or plainly separable without scenery, props, floor shadows or text, so the character edge and layers can be separated cleanly.',
  'Each reference section becomes a separate image generation prompt, so write each one as a self-contained Chinese prompt for only that reference image. Keep the same character identity, hairstyle, outfit and palette, but do not copy or repeat the main view prompt, and make the reference images genuinely different from the main view and from each other:',
  '- 【表情参考】: expression variation reference; if target.expressions lists expressions, write one 【表情参考：<expression>】 section per expression showing the same character with that expression; otherwise show neutral, closed-eyes and open-mouth expression studies.',
  '- 【配色参考】: color palette reference board with clear swatches only (hair, skin, eyes, main and accent clothing colors, accessories); do not draw the full character pose.',
  '- 【视角参考】: one three-quarter or side view reference of the same character for structure reference; do not repeat the front main view pose.',
  '- 【局部细节参考】: close-up detail reference of face features, hair strands, hands or signature accessories only; do not draw the full body.',
  '- 【遮挡参考】: hidden and occluded structure reference showing back hair, inner clothing, garment layers and front/back overlap for Live2D layer completion; do not repeat the full-body main view.',
  'Prohibitions for the main view and reference images: no multi-panel sheet, grid, collage, multiple views, multiple characters, text, watermark, signature, logo, complex background, cropped limbs or merged subjects. Each image must contain only its own single subject.',
  'When ## current-board-prompt exists, revise all sections according to ## feedback and preserve unrelated facts. When it is (none), write a new complete prompt from ## target, ## source-prompt and the source artwork.',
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
  /角色设定图(?!风格)/,
  /(?:两张|2\s*张)\s*(?:参考|参考图|立绘|图)/,
  /(?:闭眼|张嘴)[^。；\n]{0,12}(?:两张|两版|2\s*张|2\s*版)/,
  /multi[- ]?panel/i,
  /character sheet/i,
  /turnaround/i
]

const NEGATION_WINDOW =
  /(?:不要|不得|禁止|避免|不能|无需|不画|不做|不制作|不采用|不使用|不生成|不呈现|不包含|无须|不拆成|不拆为|不是|no\s+|never\s+|without\s+)[^。；\n]{0,12}$/i

function hasUnnegatedMatch(text: string, pattern: RegExp): boolean {
  const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
  for (const match of text.matchAll(global)) {
    const index = match.index ?? 0
    const prefix = text.slice(Math.max(0, index - 24), index)
    if (!NEGATION_WINDOW.test(prefix)) return true
  }
  return false
}

function normalizedPrompt(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function promptIssue(code: string, message: string): AgentOutputGuardResult['issues'][number] {
  return { code, path: 'prompt', message }
}

function mainPromptIssues(mainPrompt: string): AgentOutputGuardResult['issues'] {
  const issues: AgentOutputGuardResult['issues'] = []
  if (mainPrompt.length < 40) {
    issues.push(
      promptIssue('BOARD_PROMPT_TOO_SHORT', 'Prompt must be a complete production prompt, not a fragment.')
    )
  }
  if (!/(主视图|正面)/.test(mainPrompt)) {
    issues.push(promptIssue('BOARD_PROMPT_MISSING_VIEW', 'Prompt must describe one front-facing main view.'))
  }
  if (!/(背景|透明)/.test(mainPrompt)) {
    issues.push(
      promptIssue(
        'BOARD_PROMPT_MISSING_BACKGROUND',
        'Prompt must specify a transparent or separable background.'
      )
    )
  }
  if (BOARD_PROMPT_FORBIDDEN_PATTERNS.some((pattern) => hasUnnegatedMatch(mainPrompt, pattern))) {
    issues.push(
      promptIssue(
        'BOARD_PROMPT_FORBIDDEN_LAYOUT',
        'Prompt must not request multi-panel, multi-view, multi-image or grid layouts.'
      )
    )
  }
  return issues
}

function missingReferenceIssues(
  references: readonly BoardReferencePrompt[]
): AgentOutputGuardResult['issues'] {
  const issues: AgentOutputGuardResult['issues'] = []
  for (const role of BOARD_REFERENCE_ASSET_ROLES) {
    if (!references.some((reference) => reference.role === role)) {
      issues.push(
        promptIssue('BOARD_PROMPT_MISSING_REFERENCE', `Prompt must include a ${role} reference section.`)
      )
    }
  }
  return issues
}

function duplicateReferenceIssues(
  references: readonly BoardReferencePrompt[],
  mainPrompt: string
): AgentOutputGuardResult['issues'] {
  const issues: AgentOutputGuardResult['issues'] = []
  const mainNormalized = normalizedPrompt(mainPrompt)
  const seen = new Map<string, string>()
  if (mainNormalized.length > 0) seen.set(mainNormalized, 'main')
  for (const reference of references) {
    const normalized = normalizedPrompt(reference.prompt)
    if (normalized.length < 20) {
      issues.push(
        promptIssue(
          'BOARD_PROMPT_REFERENCE_TOO_SHORT',
          `Reference prompt ${reference.label} must describe its own complete image.`
        )
      )
      continue
    }
    const duplicate = seen.get(normalized)
    if (duplicate !== undefined) {
      issues.push(
        promptIssue(
          'BOARD_PROMPT_DUPLICATE_SECTION',
          `Reference prompt ${reference.label} repeats ${duplicate}.`
        )
      )
      continue
    }
    if (mainNormalized.length >= 40 && normalized.includes(mainNormalized)) {
      issues.push(
        promptIssue(
          'BOARD_PROMPT_REFERENCE_REPEATS_MAIN',
          `Reference prompt ${reference.label} must not repeat the main view prompt.`
        )
      )
      continue
    }
    seen.set(normalized, reference.label)
  }
  return issues
}

async function boardPromptGuard({ value }: AgentOutputGuardInput): Promise<AgentOutputGuardResult> {
  const parsed = live2dBoardPromptSchema.safeParse(value)
  if (!parsed.success) {
    return {
      ok: false,
      issues: [{ code: 'BOARD_PROMPT_INVALID', path: '$', message: 'prompt must be a non-empty string' }]
    }
  }
  const sections = parseBoardPromptSections(parsed.data.prompt.trim())
  const mainPrompt = sections.mainPrompt?.trim() ?? ''
  const issues: AgentOutputGuardResult['issues'] = [
    ...sections.unknownTitles.map((title) =>
      promptIssue('BOARD_PROMPT_UNKNOWN_SECTION', `Unknown board prompt section: ${title}.`)
    ),
    ...(mainPrompt.length === 0 || sections.references.length === 0
      ? [
          promptIssue(
            'BOARD_PROMPT_MISSING_SECTIONS',
            'Prompt must contain 【主视图】 and reference sections.'
          )
        ]
      : mainPromptIssues(mainPrompt)),
    ...missingReferenceIssues(sections.references),
    ...duplicateReferenceIssues(sections.references, mainPrompt)
  ]
  return { ok: issues.length === 0, issues }
}

/** 提示词 Agent 只返回整段全文，角色板与原提示词都作为身份证据读取。 */
export const live2dBoardPromptDefinition: SingleAgentDefinition = {
  id: LIVE2D_BOARD_PROMPT_AGENT_ID,
  version: LIVE2D_PREPARATION_DEFINITION_VERSION,
  kind: 'single',
  systemPrompt: BOARD_PROMPT_SYSTEM_PROMPT,
  allowedTools: [...PREPARATION_EXTRA_TOOLS],
  toolApprovalOverrides: RESEARCH_APPROVAL_OVERRIDES,
  outputSchema: live2dBoardPromptSchema,
  outputGuard: boardPromptGuard,
  proposalSchema: LIVE2D_BOARD_PROMPT_SCHEMA,
  ambiguityHandling: 'fail_with_questions',
  projection: {
    id: LIVE2D_BOARD_PROMPT_AGENT_ID,
    version: LIVE2D_PREPARATION_DEFINITION_VERSION,
    project: ({ snapshot }) => boardPromptProjection(snapshot)
  },
  limits: {
    // UI 跨反馈复用同一会话 sessionId，历史会逐轮累积，保留显式上限兜底。
    contextBudgetTokens: 64_000,
    maxOutputTokens: 8_192
  }
}

/** 生图工作流只执行一次固定工具调用，提示词正文与序号来自冻结快照。 */
export const live2dBoardGenerateDefinition: WorkflowAgentDefinition = {
  id: LIVE2D_BOARD_GENERATE_AGENT_ID,
  version: LIVE2D_PREPARATION_DEFINITION_VERSION,
  kind: 'workflow',
  systemPrompt:
    'Generate one single-character Live2D board main view and its reference images from the frozen prompt.',
  allowedTools: [LIVE2D_BOARD_GENERATE_TOOL_ID, ...PREPARATION_EXTRA_TOOLS],
  toolApprovalOverrides: RESEARCH_APPROVAL_OVERRIDES,
  outputSchema: live2dBoardGenerationSchema,
  proposalSchema: LIVE2D_BOARD_GENERATION_SCHEMA,
  ambiguityHandling: 'fail_with_questions',
  projection: {
    id: LIVE2D_BOARD_GENERATE_AGENT_ID,
    version: LIVE2D_PREPARATION_DEFINITION_VERSION,
    project: ({ snapshot }) => boardGenerationProjection(snapshot)
  },
  limits: {},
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
        const retryMainAssetId = stringOf(view?.retryMainAssetId)
        const retryMainHash = stringOf(view?.retryMainHash)
        const retryActions = boardExpressionRetryActionsSchema.safeParse(view?.retryActions)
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
          ...(imageSize === null ? {} : { imageSize }),
          ...(retryMainAssetId !== null && retryMainHash !== null && retryActions.success
            ? {
                retryMainAssetId,
                retryMainHash,
                retryActions: retryActions.data
              }
            : {})
        }
      }
    }
  ]
}

export const live2dPreparationAgentDefinitions: readonly AgentDefinition[] = [
  live2dBoardPromptDefinition,
  live2dBoardGenerateDefinition
]
