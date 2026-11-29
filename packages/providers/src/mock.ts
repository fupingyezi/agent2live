import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { ProviderError, type ProviderErrorCode } from './errors'
import type {
  ChatMessage,
  ChatProvider,
  ChatRequest,
  ChatResult,
  ChatStreamEvent,
  GeneratedImage,
  ImageProvider,
  ImageRequest,
  ImageResult,
  ProviderRequestContext
} from './types'

interface MockOptions {
  delayMs?: number
  failWith?: ProviderErrorCode
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProviderError('PROVIDER_CANCELLED', 'mock request cancelled'))
      return
    }
    const timer = setTimeout(resolve, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new ProviderError('PROVIDER_CANCELLED', 'mock request cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    setTimeout(() => signal?.removeEventListener('abort', onAbort), ms + 1)
  })
}

function maybeFail(options: MockOptions): void {
  if (options.failWith) {
    throw new ProviderError(options.failWith, `mock failure: ${options.failWith}`)
  }
}

interface MockReverseEnvelope {
  purpose: string
  globalNotes?: string
  requirements: Array<{ id: string; text: string; strength: 'must' | 'prefer' | 'avoid' }>
  materials: Array<{ assetId: string; role: string; note: string; locked: boolean }>
}

interface MockSuggestionEnvelope {
  purpose: string
  intent: string
  blocks: Array<{ id: string; weight: number; locked: boolean }>
}

function isMockSuggestionEnvelope(value: unknown): value is MockSuggestionEnvelope {
  if (typeof value !== 'object' || value === null) return false
  const envelope = value as Record<string, unknown>
  if (typeof envelope.intent !== 'string' || !Array.isArray(envelope.blocks)) return false
  return envelope.blocks.every((block) => {
    if (typeof block !== 'object' || block === null) return false
    const entry = block as Record<string, unknown>
    return (
      typeof entry.id === 'string' &&
      typeof entry.weight === 'number' &&
      Number.isFinite(entry.weight) &&
      typeof entry.locked === 'boolean'
    )
  })
}

function mockSuggestion(envelope: MockSuggestionEnvelope): string {
  const used = new Set(envelope.blocks.map((block) => block.id))
  let id = 'ai.suggestion.mock'
  let suffix = 1
  while (used.has(id)) {
    id = `ai.suggestion.mock.${suffix}`
    suffix += 1
  }
  const weighted = envelope.blocks
    .filter((block) => !block.locked)
    .map((block) => ({
      block,
      after: Math.min(2, Math.round((block.weight + 0.2) * 10) / 10)
    }))
    .find((entry) => entry.after !== entry.block.weight)
  const operations: Array<Record<string, unknown>> = [
    {
      op: 'add',
      block: {
        id,
        category: 'style',
        label: 'AI 建议',
        text: envelope.intent.slice(0, 4000),
        weight: 1,
        locked: false,
        confidence: 0.5,
        evidence: [],
        source: 'ai-suggestion',
        priority: 10,
        requirementRefs: [],
        materialRefs: []
      }
    }
  ]
  if (weighted) {
    operations.push({
      op: 'setWeight',
      blockId: weighted.block.id,
      before: weighted.block.weight,
      after: weighted.after,
      reason: '提高权重'
    })
  }
  return JSON.stringify({ operations, warnings: [] })
}

export function structuredMockResponse(text: string): string | null {
  const marker = text.split('\n').find((line) => line.startsWith('AGENT2LIVE_MOCK_INPUT='))
  if (!marker) return null
  let parsed: { purpose?: unknown }
  try {
    parsed = JSON.parse(
      Buffer.from(marker.slice('AGENT2LIVE_MOCK_INPUT='.length), 'base64url').toString('utf8')
    ) as { purpose?: unknown }
  } catch {
    return null
  }
  if (parsed.purpose === 'prompt.suggestion') {
    return isMockSuggestionEnvelope(parsed) ? mockSuggestion(parsed) : null
  }
  if (parsed.purpose !== 'prompt.reverse') return null
  const envelope = parsed as unknown as MockReverseEnvelope
  const must = envelope.requirements.filter((item) => item.strength === 'must')
  const prefer = envelope.requirements.filter((item) => item.strength === 'prefer')
  const avoid = envelope.requirements.filter((item) => item.strength === 'avoid')
  const materialRefs = envelope.materials.map((item) => item.assetId).slice(0, 20)
  const evidence = materialRefs.map((assetId) => ({ assetId }))
  const base = {
    weight: 1,
    locked: false,
    confidence: 0.8,
    source: 'vision-model' as const,
    priority: 0,
    materialRefs: [] as string[]
  }
  const blocks: Array<Record<string, unknown>> = [
    {
      ...base,
      id: 'subject.identity',
      category: 'subject' as const,
      label: '人物身份',
      text: (must.map((item) => item.text).join('，') || envelope.globalNotes || '角色主体').slice(0, 4000),
      evidence,
      requirementRefs: must.map((item) => item.id).slice(0, 50),
      materialRefs
    }
  ]
  if (prefer.length > 0) {
    blocks.push({
      ...base,
      id: 'style.requested',
      category: 'style' as const,
      label: '风格要求',
      text: prefer
        .map((item) => item.text)
        .join('，')
        .slice(0, 4000),
      evidence: [],
      requirementRefs: prefer.map((item) => item.id).slice(0, 50),
      materialRefs: []
    })
  }
  const negativeBlocks =
    avoid.length > 0
      ? [
          {
            weight: 1,
            locked: false,
            confidence: 0.8,
            source: 'vision-model' as const,
            priority: 0,
            materialRefs: [] as string[],
            evidence: [],
            id: 'negative.avoid',
            category: 'negative' as const,
            label: '避免项',
            text: avoid
              .map((item) => item.text)
              .join('，')
              .slice(0, 4000),
            requirementRefs: avoid.map((item) => item.id).slice(0, 50)
          }
        ]
      : []
  return JSON.stringify({ blocks, negativeBlocks, warnings: [] })
}

export function chatPromptText(request: ChatRequest): string {
  const last = [...request.messages].reverse().find((message) => message.role === 'user')
  if (!last) return ''
  if (typeof last.content === 'string') return last.content
  return last.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
}

interface MockToolEnvelope {
  steps: Array<{ name: string; arguments: unknown }>
  finalOutput?: unknown
}

function messageText(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
}

function systemText(request: ChatRequest): string {
  return request.messages
    .filter((message) => message.role === 'system')
    .map(messageText)
    .join('\n')
}

/** 工具结果按调用顺序进入 history；模拟协议只读取最后一个结果，避免跨轮串用。 */
function toolResultRecords(request: ChatRequest): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = []
  for (const message of request.messages) {
    if (message.role !== 'tool') continue
    try {
      const parsed: unknown = JSON.parse(messageText(message))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
      const record = parsed as Record<string, unknown>
      // 运行时把工具执行结果包在 ok/output 信封里；模拟协议只消费实际输出。
      const output = record['output']
      const normalized =
        record['ok'] === true && typeof output === 'object' && output !== null && !Array.isArray(output)
          ? (output as Record<string, unknown>)
          : record
      records.push(normalized)
    } catch {
      // 工具结果不是 JSON 时视为不可用；模拟协议不会猜测内容。
    }
  }
  return records
}

function numberField(record: Record<string, unknown> | undefined, key: string): number | null {
  const value = record?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function toolAvailable(request: ChatRequest, name: string): boolean {
  return (request.tools ?? []).some((tool) => tool.function.name === name)
}

function toolCallResult(request: ChatRequest, name: string, args: Record<string, unknown>): ChatResult {
  return {
    text: '',
    model: request.model ?? 'mock-chat',
    providerRequestId: null,
    usage: { inputTokens: 0, outputTokens: 0 },
    toolCalls: [
      { id: `call_${name.replace(/[^a-z0-9]/gi, '_')}_1`, name, argumentsJson: JSON.stringify(args) }
    ]
  }
}

function finalMockResult(request: ChatRequest, payload: unknown): ChatResult {
  const text = JSON.stringify(payload)
  return {
    text,
    model: request.model ?? 'mock-chat',
    providerRequestId: null,
    usage: { inputTokens: 0, outputTokens: text.length }
  }
}

function lineValue(text: string, key: string): string | null {
  const match = new RegExp(`^${key}=(.*)$`, 'm').exec(text)
  return match === null ? null : (match[1] ?? '').trim()
}

const VISION_POLICY = 'You review the frozen Live2D preparation artwork'

const READY_ART_POLICY = 'You generate one layer-ready Live2D artwork candidate'

const LAYER_COORDINATOR_POLICY = 'You are the Live2D layer optimization coordinator'

const RIG_COORDINATOR_POLICY = 'You are the Live2D rig optimization coordinator'

/**
 * 视觉审计先调用确定性检查工具，再按检查指标给出观察：
 * 背景与颜色由指标决定，单张主体图无法证明四肢遮挡时返回 needs_user。
 */
function visionAuditMock(request: ChatRequest): ChatResult | null {
  const prompt = chatPromptText(request)
  const projectVersionId = lineValue(prompt, 'projectVersionId')
  const sampledSubject = /^- assetId=(\S+) role=subject$/m.exec(prompt)
  const documentSubject = lineValue(prompt, 'subjectAssetId')
  const subjectAssetId =
    sampledSubject?.[1] ?? (documentSubject === null || documentSubject === '(none)' ? null : documentSubject)
  if (projectVersionId === null || subjectAssetId === null) return null
  const results = toolResultRecords(request)
  if (results.length === 0) {
    if (!toolAvailable(request, 'image.inspect')) return null
    return toolCallResult(request, 'image.inspect', { projectVersionId, subjectAssetId })
  }
  const script = results[results.length - 1]!
  const metrics =
    typeof script['metrics'] === 'object' && script['metrics'] !== null
      ? (script['metrics'] as Record<string, unknown>)
      : undefined
  const backgroundDistance = numberField(metrics, 'backgroundDistance')
  const colorShare = numberField(metrics, 'colorShare')
  const checks = [
    {
      id: 'background.separability',
      status: backgroundDistance !== null && backgroundDistance >= 30 ? 'pass' : 'warning',
      message:
        backgroundDistance !== null && backgroundDistance >= 30
          ? '背景与主体颜色距离足够，可按 alpha 分离。'
          : '背景与主体的颜色距离偏低，需要人工确认抠图边界。',
      confidence: 0.86
    },
    {
      id: 'color.separation',
      status: colorShare !== null && colorShare >= 0.98 ? 'warning' : 'pass',
      message:
        colorShare !== null && colorShare >= 0.98
          ? '前景颜色高度集中，层间对比可能不足。'
          : '前景颜色分布可支持分层后的独立图层。',
      confidence: 0.82
    },
    {
      id: 'pose.occlusion',
      status: 'needs_user',
      message: '单张主体图无法确认四肢之间的遮挡关系，需要用户确认。',
      confidence: 0.4
    },
    {
      id: 'expression.info',
      status: 'pass',
      message: '五官与表情区域在图像中可见。',
      confidence: 0.8
    },
    {
      id: 'text.presence',
      status: 'pass',
      message: '画面中没有检测到文字或水印。',
      confidence: 0.9
    },
    {
      id: 'props.risk',
      status: 'pass',
      message: '没有发现复杂道具遮挡主体。',
      confidence: 0.75
    },
    {
      id: 'identity.anchors',
      status: 'pass',
      message: '脸型、发色与服装配色可以作为身份锚点。',
      confidence: 0.8
    }
  ]
  return finalMockResult(request, {
    schemaVersion: 'live2d-vision-observation/1',
    checks,
    identityAnchors: ['保持脸型、发型与服装配色一致'],
    summary: '基于确定性检查指标的模拟视觉审计。'
  })
}

/** 生成运行只调用一次图像工具，并把工具返回的唯一候选原样作为最终输出。 */
function readyArtMock(request: ChatRequest): ChatResult | null {
  const prompt = chatPromptText(request)
  const projectVersionId = lineValue(prompt, 'projectVersionId')
  const planHash = lineValue(prompt, 'planHash')
  if (projectVersionId === null || planHash === null) return null
  const results = toolResultRecords(request)
  const generated = results[results.length - 1]
  if (generated === undefined) {
    if (!toolAvailable(request, 'image.generate')) return null
    return toolCallResult(request, 'image.generate', { projectVersionId, planHash, count: 1 })
  }
  const candidates = generated['candidates']
  if (!Array.isArray(candidates) || candidates.length === 0) return null
  const first = candidates[0] as Record<string, unknown>
  const assetId = typeof first['assetId'] === 'string' ? first['assetId'] : null
  const width = numberField(first, 'width')
  const height = numberField(first, 'height')
  if (assetId === null || width === null || height === null) return null
  return finalMockResult(request, {
    schemaVersion: 'live2d-ready-art-generation/1',
    candidates: [{ assetId, width, height }],
    providerVersion:
      typeof generated['providerVersion'] === 'string' ? generated['providerVersion'] : 'mock-image'
  })
}

/** 图层协调者先读取文档，再给出一个重命名目标层的类型化候选。 */
function layerOptimizeMock(request: ChatRequest): ChatResult | null {
  const prompt = chatPromptText(request)
  const documentId = /^documentId=(\S+)/m.exec(prompt)?.[1] ?? null
  const intent = lineValue(prompt, 'intent')
  const targetLayerIds = lineValue(prompt, 'targetLayerIds')
  if (documentId === null || intent === null || targetLayerIds === null) return null
  const results = toolResultRecords(request)
  if (results.length === 0) {
    if (!toolAvailable(request, 'document.read')) return null
    return toolCallResult(request, 'document.read', { documentId })
  }
  const targetId = targetLayerIds.split(',').map((value) => value.trim())[0]
  if (targetId === undefined || targetId.length === 0) return null
  return finalMockResult(request, {
    intent,
    operations: [{ type: 'rename_layer', layerId: targetId, name: 'AI 优化图层' }],
    evidence: { summary: '模拟图层优化候选', previewAssetIds: [] }
  })
}

/** 绑定协调者先读取绑定摘要，再对已有参数提交一个类型化范围修正。 */
function rigOptimizeMock(request: ChatRequest): ChatResult | null {
  const prompt = chatPromptText(request)
  const documentId = /^documentId=(\S+)/m.exec(prompt)?.[1] ?? null
  const intent = lineValue(prompt, 'intent')
  if (documentId === null || intent === null) return null
  const results = toolResultRecords(request)
  if (results.length === 0) {
    if (!toolAvailable(request, 'rig.read_state')) return null
    return toolCallResult(request, 'rig.read_state', { documentId })
  }
  const parameter = /^parameter=(\S+) /m.exec(prompt)
  if (parameter === null) return null
  return finalMockResult(request, {
    intent,
    operations: [
      {
        type: 'set_parameter',
        parameterId: parameter[1]!,
        min: -1,
        max: 1,
        defaultValue: 0
      }
    ],
    evidence: { summary: '模拟绑定参数修正', previewAssetIds: [] }
  })
}

export function live2dMockResponse(request: ChatRequest): ChatResult | null {
  const policy = systemText(request)
  if (policy.includes(VISION_POLICY)) return visionAuditMock(request)
  if (policy.includes(READY_ART_POLICY)) return readyArtMock(request)
  if (policy.includes(LAYER_COORDINATOR_POLICY)) return layerOptimizeMock(request)
  if (policy.includes(RIG_COORDINATOR_POLICY)) return rigOptimizeMock(request)
  return null
}

function mockToolResponse(request: ChatRequest): ChatResult | null {
  if (!request.tools || request.tools.length === 0) return null
  const text = chatPromptText(request)
  const match = /AGENT2LIVE_MOCK_TOOL=([A-Za-z0-9_-]+)/.exec(text)
  if (!match) return null
  let envelope: MockToolEnvelope
  try {
    envelope = JSON.parse(Buffer.from(match[1]!, 'base64url').toString('utf8')) as MockToolEnvelope
  } catch {
    return null
  }
  if (!Array.isArray(envelope.steps)) return null
  const settled = request.messages.filter((message) => message.role === 'tool').length
  if (settled < envelope.steps.length) {
    const step = envelope.steps[settled]!
    return {
      text: '',
      model: request.model ?? 'mock-chat',
      providerRequestId: null,
      usage: { inputTokens: text.length, outputTokens: 0 },
      toolCalls: [
        { id: `call_mock_${settled + 1}`, name: step.name, argumentsJson: JSON.stringify(step.arguments) }
      ]
    }
  }
  return {
    text: envelope.finalOutput === undefined ? '' : JSON.stringify(envelope.finalOutput),
    model: request.model ?? 'mock-chat',
    providerRequestId: null,
    usage: { inputTokens: text.length, outputTokens: 0 }
  }
}

/** 流式固定窗口：同一条 mock 响应按 4 字符切分，保证增量数量可预期。 */
const MOCK_STREAM_WINDOW = 4

async function mockChatResult(
  request: ChatRequest,
  context: ProviderRequestContext,
  options: MockOptions
): Promise<ChatResult> {
  await sleep(options.delayMs ?? 0, context.signal)
  maybeFail(options)
  const toolResponse = mockToolResponse(request)
  if (toolResponse) return toolResponse
  const live2d = live2dMockResponse(request)
  if (live2d) return live2d
  const text = chatPromptText(request)
  const structured = structuredMockResponse(text)
  return {
    text: structured ?? `mock:${text}`,
    model: request.model ?? 'mock-chat',
    providerRequestId: `mock-${context.requestId}`,
    usage: { inputTokens: text.length, outputTokens: (structured ?? text).length + 5 }
  }
}

export function createMockChatProvider(options: MockOptions = {}): ChatProvider {
  return {
    kind: 'chat',
    async generate(request: ChatRequest, context: ProviderRequestContext): Promise<ChatResult> {
      return mockChatResult(request, context, options)
    },
    async *generateStream(
      request: ChatRequest,
      context: ProviderRequestContext
    ): AsyncGenerator<ChatStreamEvent> {
      const result = await mockChatResult(request, context, options)
      for (let offset = 0; offset < result.text.length; offset += MOCK_STREAM_WINDOW) {
        if (context.signal?.aborted) {
          throw new ProviderError('PROVIDER_CANCELLED', 'mock request cancelled')
        }
        yield { type: 'text_delta', text: result.text.slice(offset, offset + MOCK_STREAM_WINDOW) }
      }
      yield { type: 'completed', result }
    }
  }
}

export function createMockImageProvider(options: MockOptions = {}): ImageProvider {
  return {
    kind: 'image',
    async generate(request: ImageRequest, context: ProviderRequestContext): Promise<ImageResult> {
      await sleep(options.delayMs ?? 0, context.signal)
      maybeFail(options)
      const count = Math.max(1, Math.min(request.count ?? 1, 4))
      const images: GeneratedImage[] = []
      for (let index = 0; index < count; index++) {
        const digest = createHash('sha256')
          .update(`${request.prompt}:${index}${request.seed === undefined ? '' : `|${request.seed}`}`)
          .digest()
        const bytes = await sharp({
          create: {
            width: 256,
            height: 256,
            channels: 4,
            background: {
              r: digest[0]!,
              g: digest[1]!,
              b: digest[2]!,
              alpha: 1
            }
          }
        })
          .png()
          .toBuffer()
        images.push({
          data: bytes,
          mimeType: 'image/png',
          sha256: createHash('sha256').update(bytes).digest('hex'),
          width: 256,
          height: 256
        })
      }
      return {
        images,
        model: 'mock-image',
        providerRequestId: `mock-${context.requestId}`
      }
    }
  }
}
