import { hashCanonical } from '@agent2live/contracts'
import { AgentRuntimeError } from '../agent/errors'
import { type AgentImagePart, type AgentMessage } from '../loop/messages'
import {
  type ContextAccounting,
  type ContextProjection,
  type ContextSection,
  type ContextTruncation
} from './types'
import { type MediaResolver } from '../ports/runtime'
import type { CompiledOutputContract } from '../output/contract'
import { estimateHistoryTokens, estimateTokens, mediaTokenEstimate } from './tokens'

export {
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  MEDIA_TOKEN_ESTIMATE,
  estimateHistoryTokens,
  estimateTokens,
  mediaTokenEstimate
} from './tokens'

const utf8Encoder = new TextEncoder()

/** 投影缓存按快照对象身份与 step 输入缓存结果；快照不是对象时不缓存。 */
export interface ProjectionCache {
  sections(
    projection: ContextProjection,
    snapshot: unknown,
    steers: readonly string[],
    injected: readonly string[]
  ): ContextSection[]
}

export function createProjectionCache(): ProjectionCache {
  const bySnapshot = new WeakMap<object, Map<string, ContextSection[]>>()
  return {
    sections(projection, snapshot, steers, injected) {
      if ((typeof snapshot !== 'object' && typeof snapshot !== 'function') || snapshot === null) {
        return projection.project({ snapshot, steers, injected })
      }
      let byKey = bySnapshot.get(snapshot)
      if (!byKey) {
        byKey = new Map()
        bySnapshot.set(snapshot, byKey)
      }
      const key = `${projection.id}@${projection.version}:${hashCanonical({ steers, injected })}`
      const cached = byKey.get(key)
      if (cached) return cached
      const sections = projection.project({ snapshot, steers, injected })
      byKey.set(key, sections)
      return sections
    }
  }
}

export interface AssembleInput {
  systemPrompt: string
  projection: ContextProjection | null
  /** 可选的 run 级投影缓存；同一快照与 step 输入只投影一次。 */
  projectionCache?: ProjectionCache
  snapshot: unknown
  steers: readonly string[]
  injected: readonly string[]
  history: AgentMessage[]
  budgetTokens: number
  media: MediaResolver
  /** Harness 注入的运行期稳定上下文，例如编排阶段；参与渲染与上下文 hash。 */
  extraSections?: ContextSection[]
  /** 绑定 Skill 的指令摘要；排在投影节之后，参与渲染与上下文 hash，但不参与截断。 */
  skillSections?: ContextSection[]
  /** 运行中工具产出的图：每次装配重新计算，排在稳定节之后、Skill 之前。 */
  runtimeMedia?: ContextSection
  /** 预算提醒：随步重算，排在运行期媒体之后、Skill 之前。 */
  budgetReminder?: ContextSection
  /** 模型输出契约是运行规则：始终追加，且不参与采样截断。 */
  outputContract?: CompiledOutputContract
}

export interface AssembledContext {
  messages: AgentMessage[]
  contextHash: string
  truncations: ContextTruncation[]
  estimatedTokens: number
  accounting: ContextAccounting
}

function renderSections(sections: ContextSection[]): string {
  return sections.map((section) => `## ${section.id}\n${section.text}`).join('\n\n')
}

/** 截断审计的字节量按该节完整 JSON 计算，媒体引用是其中唯一被裁掉的部分。 */
function sectionBytes(section: ContextSection, mediaCount: number): number {
  const media = (section.media ?? []).slice(0, mediaCount)
  return utf8Encoder.encode(JSON.stringify({ ...section, media })).byteLength
}

interface ResolvedMediaEntry {
  reference: NonNullable<ContextSection['media']>[number]
  image: AgentImagePart | null
  tokens: number
}

/** 先解析全部媒体并用真实尺寸估算 token；运行中产出的图解析失败按单张丢弃。 */
async function resolveSectionMedia(
  input: AssembleInput,
  section: ContextSection,
  onTokens: (tokens: number) => void
): Promise<{ entries: ResolvedMediaEntry[]; truncations: ContextTruncation[] }> {
  const references = section.media ?? []
  const isRuntimeMedia = input.runtimeMedia?.id === section.id
  const entries: ResolvedMediaEntry[] = []
  let failed = 0
  for (const reference of references) {
    try {
      const image = await input.media.resolve(reference.assetId)
      const tokens = mediaTokenEstimate(image.width, image.height)
      entries.push({ reference, image, tokens })
      onTokens(tokens)
    } catch (error) {
      // 运行中产出的图可能已被清理：丢这一张，不让整步装配失败；投影等稳定输入仍然按错误处理。
      if (!isRuntimeMedia) throw error
      entries.push({ reference, image: null, tokens: 0 })
      failed += 1
    }
  }
  const truncations =
    failed === 0
      ? []
      : [
          {
            sectionId: section.id,
            reason: 'sampled_media_dropped' as const,
            dropped: failed,
            beforeBytes: sectionBytes(section, references.length),
            afterBytes: sectionBytes(section, references.length - failed)
          }
        ]
  return { entries, truncations }
}

/** 仅比较已渲染的内容，不记录正文或候选指纹；命中是潜在重复而非源身份相等。 */
function sectionAccounting(
  sections: ContextSection[],
  history: AgentMessage[]
): ContextAccounting['sections'] {
  return sections.map((section) => {
    const diagnostic = section.diagnostic
    const potentialHistoryOverlap = diagnostic?.historyItems?.filter((item) =>
      history.some(
        (message) =>
          message.role === item.role &&
          (message.text.trim() === item.text.trim() ||
            (item.text.length >= 8 && message.text.includes(item.text)))
      )
    ).length
    return {
      id: section.id,
      estimatedTokens: estimateTokens(renderSections([section])),
      ...(diagnostic === undefined ? {} : { records: diagnostic.records }),
      ...(potentialHistoryOverlap === undefined ? {} : { potentialHistoryOverlap })
    }
  })
}

function renderInputSections(input: AssembleInput) {
  const projected = input.projection
    ? (input.projectionCache?.sections(input.projection, input.snapshot, input.steers, input.injected) ??
      input.projection.project({ snapshot: input.snapshot, steers: input.steers, injected: input.injected }))
    : []
  // Skill 指令是运行规则，不进入采样：预算不足时只丢媒体，仍不够就整体失败。
  const sections = [
    ...projected,
    ...(input.extraSections ?? []),
    ...(input.runtimeMedia ? [input.runtimeMedia] : []),
    ...(input.budgetReminder ? [input.budgetReminder] : []),
    ...(input.skillSections ?? []),
    ...(input.outputContract
      ? [{ id: 'output-contract', kind: 'summary' as const, text: input.outputContract.promptText }]
      : [])
  ]
  const parts = [renderSections(sections)]
  if (input.injected.length > 0) {
    parts.push(`## 用户补充上下文\n${input.injected.map((text) => `- ${text}`).join('\n')}`)
  }
  if (input.steers.length > 0) {
    parts.push(`## 用户转向指示\n${input.steers.map((text) => `- ${text}`).join('\n')}`)
  }
  const userText = parts.filter((part) => part.length > 0).join('\n\n')

  return { sections, userText }
}

export async function assembleContext(input: AssembleInput): Promise<AssembledContext> {
  const { sections, userText } = renderInputSections(input)
  const systemTokens = estimateTokens(input.systemPrompt)
  const userTokens = estimateTokens(userText)
  const historyTokens = estimateHistoryTokens(input.history)
  const mediaSections = sections.filter((section) => (section.media?.length ?? 0) > 0)
  const resolvedMedia = new Map<string, ResolvedMediaEntry[]>()
  const runtimeTruncations: ContextTruncation[] = []
  let mediaTokens = 0
  for (const section of mediaSections) {
    const entries = await resolveSectionMedia(input, section, (tokens) => {
      mediaTokens += tokens
    })
    resolvedMedia.set(section.id, entries.entries)
    runtimeTruncations.push(...entries.truncations)
  }

  const total = (): number => systemTokens + userTokens + historyTokens + mediaTokens
  const truncations: ContextTruncation[] = []
  const kept = new Map<string, number>()
  for (const section of mediaSections) kept.set(section.id, section.media?.length ?? 0)
  for (const section of [...mediaSections].reverse()) {
    const entries = resolvedMedia.get(section.id) ?? []
    const current = kept.get(section.id) ?? 0
    let dropped = 0
    while (total() > input.budgetTokens && dropped < current) {
      const entry = entries[current - dropped - 1]
      if (entry !== undefined) mediaTokens -= entry.tokens
      dropped += 1
    }
    if (dropped > 0) {
      kept.set(section.id, current - dropped)
      truncations.push({
        sectionId: section.id,
        reason: 'sampled_media_dropped',
        dropped,
        beforeBytes: sectionBytes(section, current),
        afterBytes: sectionBytes(section, current - dropped)
      })
    }
  }
  truncations.push(...runtimeTruncations)
  if (total() > input.budgetTokens) {
    throw new AgentRuntimeError('CONTEXT_BUDGET_EXCEEDED', {
      required: total(),
      budget: input.budgetTokens
    })
  }

  const images: AgentImagePart[] = []
  const resolvedImages = new Map<string, AgentImagePart>()
  for (const section of mediaSections) {
    const keep = kept.get(section.id) ?? 0
    const entries = resolvedMedia.get(section.id) ?? []
    for (const entry of entries.slice(0, keep)) {
      if (entry.image === null) continue
      images.push(entry.image)
      resolvedImages.set(`${entry.reference.assetId}:${entry.reference.mimeType}`, entry.image)
    }
  }

  const userMessage: AgentMessage =
    images.length > 0 ? { role: 'user', text: userText, images } : { role: 'user', text: userText }

  const contextHash = hashCanonical({
    system: input.systemPrompt,
    outputContractHash: input.outputContract?.schemaHash ?? null,
    projection: input.projection ? `${input.projection.id}@${input.projection.version}` : null,
    sections: sections.map((section) => ({
      id: section.id,
      kind: section.kind,
      text: section.text,
      media: (section.media ?? []).slice(0, kept.get(section.id) ?? 0).map((reference) => ({
        assetId: reference.assetId,
        mimeType: reference.mimeType,
        hash: resolvedImages.get(`${reference.assetId}:${reference.mimeType}`)?.hash ?? null
      }))
    })),
    injected: input.injected,
    steers: input.steers
  })

  return {
    messages: [{ role: 'system', text: input.systemPrompt }, userMessage, ...input.history],
    contextHash,
    truncations,
    estimatedTokens: total(),
    accounting: {
      systemTokens,
      userTokens,
      historyTokens,
      mediaTokens,
      toolTokens: 0,
      sections: sectionAccounting(sections, input.history)
    }
  }
}
