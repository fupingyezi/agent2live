import {
  boardExpressionFailuresSchema,
  boardReferenceAssetsSchema,
  targetRequirementsSchema,
  type BoardExpressionFailure,
  type BoardReferenceAsset,
  type TargetRequirements
} from '@agent2live/contracts'

export interface Live2DPreparationSourceView {
  kind: 'art_version' | 'uploaded_asset' | null
  assetId: string | null
  artVersionId: string | null
  promptVersionId: string | null
}

export interface Live2DPreparationViewV2 {
  source: Live2DPreparationSourceView
  boardPrompt: string | null
  boardPromptHash: string | null
  boardArtAssetId: string | null
  boardArtContentHash: string | null
  boardReferenceAssets: BoardReferenceAsset[]
  boardExpressionFailures: BoardExpressionFailure[]
  boardPromptHashAtGeneration: string | null
  boardGenerationCount: number
  target: TargetRequirements | null
  ready: boolean
}

export interface Live2DPreparationTransientState {
  promptRunning?: boolean
  promptProposalReady?: boolean
  boardCandidateReady?: boolean
  boardRunning?: boolean
}

export type Live2DPreparationCta =
  | 'write_prompt'
  | 'prompt_running'
  | 'apply_prompt'
  | 'generate_board'
  | 'accept_board'
  | 'board_running'
  | 'enter_layers'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function preparationSourceOf(value: unknown): Live2DPreparationSourceView {
  if (!isRecord(value)) {
    return { kind: null, assetId: null, artVersionId: null, promptVersionId: null }
  }
  const kind = value.kind === 'art_version' || value.kind === 'uploaded_asset' ? value.kind : null
  return {
    kind,
    assetId: stringOf(value.assetId),
    artVersionId: stringOf(value.artVersionId),
    promptVersionId: stringOf(value.promptVersionId)
  }
}

/** 新准备文档只保留当前全文、当前角色板和生成溯源；旧立绘字段仅用于只读回退。 */
export function readLive2DPreparationV2(state: Record<string, unknown>): Live2DPreparationViewV2 {
  const boardArtAssetId = stringOf(state.boardArtAssetId) ?? stringOf(state.layerReadyArtAssetId)
  const references = boardReferenceAssetsSchema.safeParse(state.boardReferenceAssets)
  const failures = boardExpressionFailuresSchema.safeParse(state.boardExpressionFailures)
  const target = targetRequirementsSchema.safeParse(state.target)
  const generationCount = state.boardGenerationCount
  return {
    source: preparationSourceOf(state.source),
    boardPrompt: stringOf(state.boardPrompt),
    boardPromptHash: stringOf(state.boardPromptHash),
    boardArtAssetId,
    boardArtContentHash: stringOf(state.boardArtContentHash),
    boardReferenceAssets: references.success ? references.data : [],
    boardExpressionFailures: failures.success ? failures.data : [],
    boardPromptHashAtGeneration: stringOf(state.boardPromptHashAtGeneration),
    boardGenerationCount:
      typeof generationCount === 'number' && Number.isSafeInteger(generationCount) && generationCount > 0
        ? generationCount
        : 0,
    target: target.success ? target.data : null,
    ready: state.ready === true || boardArtAssetId !== null
  }
}

export function live2dPreparationPromptIsStale(view: Live2DPreparationViewV2): boolean {
  return (
    view.boardPromptHash !== null &&
    view.boardPromptHashAtGeneration !== null &&
    view.boardPromptHash !== view.boardPromptHashAtGeneration
  )
}

export interface BoardPromptSection {
  title: string | null
  text: string
}

export interface BoardPromptStats {
  chars: number
  sections: number
}

export interface BoardPromptDiffBlock {
  kind: 'added' | 'removed'
  title: string | null
  text: string
}

export interface BoardPromptDiff {
  blocks: BoardPromptDiffBlock[]
  addedCount: number
  removedCount: number
  unchangedCount: number
}

function headingOf(paragraph: string): string | null {
  const match = /^【(.+)】$/.exec(paragraph)
  const title = match?.[1]?.trim() ?? ''
  return title.length > 0 ? title : null
}

/**
 * 提示词按空行或换行分段；【】段落只作标题，正文归入下一段。
 * 没有正文的空标题不进入视图，避免差异和全文出现无内容分节。
 */
export function boardPromptSections(prompt: string | null): BoardPromptSection[] {
  if (prompt === null) return []
  const paragraphs = prompt
    .split(/\n\s*\n|\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
  const sections: BoardPromptSection[] = []
  let open: BoardPromptSection | null = null
  for (const paragraph of paragraphs) {
    const title = headingOf(paragraph)
    if (title !== null) {
      open = { title, text: '' }
      sections.push(open)
      continue
    }
    if (open !== null && open.text.length === 0) {
      open.text = paragraph
      continue
    }
    open = { title: null, text: paragraph }
    sections.push(open)
  }
  return sections.filter((section) => section.text.length > 0)
}

/** 字数不把排版空白算进去，段数按可见分节统计。 */
export function boardPromptStats(prompt: string | null): BoardPromptStats {
  if (prompt === null) return { chars: 0, sections: 0 }
  return {
    chars: prompt.replace(/\s+/g, '').length,
    sections: boardPromptSections(prompt).length
  }
}

function keyedSections(prompt: string | null): Array<{ key: string; section: BoardPromptSection }> {
  let untitled = 0
  return boardPromptSections(prompt).map((section) => ({
    key: section.title === null ? `#${String(untitled++)}` : `title:${section.title}`,
    section
  }))
}

/**
 * 差异只列出改动的分节：同名分节先给旧文再给新文，未命名分节按出现顺序配对。
 * 未改动的分节只计数，由界面折叠成一行说明。
 */
export function boardPromptDiff(current: string | null, proposed: string | null): BoardPromptDiff {
  const currentSections = keyedSections(current)
  const proposedSections = keyedSections(proposed)
  const currentByKey = new Map(currentSections.map((item) => [item.key, item.section]))
  const matchedKeys = new Set<string>()
  const blocks: BoardPromptDiffBlock[] = []
  let addedCount = 0
  let removedCount = 0
  let unchangedCount = 0
  for (const { key, section } of proposedSections) {
    const previous = currentByKey.get(key)
    if (previous === undefined) {
      addedCount += 1
      blocks.push({ kind: 'added', title: section.title, text: section.text })
      continue
    }
    matchedKeys.add(key)
    if (previous.text === section.text) {
      unchangedCount += 1
      continue
    }
    removedCount += 1
    addedCount += 1
    blocks.push({ kind: 'removed', title: previous.title, text: previous.text })
    blocks.push({ kind: 'added', title: section.title, text: section.text })
  }
  for (const { key, section } of currentSections) {
    if (matchedKeys.has(key)) continue
    removedCount += 1
    blocks.push({ kind: 'removed', title: section.title, text: section.text })
  }
  return { blocks, addedCount, removedCount, unchangedCount }
}

/** 主操作先响应运行与候选，再按当前文档决定写提示词、生图或进入分层。 */
export function live2dPreparationCta(
  view: Live2DPreparationViewV2,
  transient: Live2DPreparationTransientState = {}
): Live2DPreparationCta {
  if (transient.promptRunning === true) return 'prompt_running'
  if (transient.promptProposalReady === true) return 'apply_prompt'
  if (transient.boardCandidateReady === true) return 'accept_board'
  if (transient.boardRunning === true) return 'board_running'
  if (view.boardPrompt === null) return 'write_prompt'
  if (view.boardArtAssetId === null) return 'generate_board'
  return 'enter_layers'
}
