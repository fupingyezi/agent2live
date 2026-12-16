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

const BOARD_PROMPT_POLICY =
  'You write one complete production prompt for a single-character Live2D reference artwork'

const BOARD_PROMPT_BASE = [
  '【角色与气质】',
  '霜，二十岁上下的少女，身形偏瘦，肩线窄，站在画面正中偏前。银白长发及腰，发梢压着一层冷灰渐变，颜色从发根到发尾由亮转暗。神情安静克制，眼神略微下垂，嘴角平直，不做笑。整体气质清冷、干净，不用夸张的表情和动作。',
  '',
  '【画面构成】',
  '正面全身，站姿，双脚并拢，双臂自然垂在身侧，双手完整露在画面里。人物居中，头顶留出约八分之一空白，脚底留出约三十分之一。构图画成平视，肩线与地面保持平行，左右尽量对称，方便后面翻转复用。',
  '',
  '【面部与五官】',
  '脸型偏窄，下颌线清晰但不锐利。眼睛为浅灰绿色，上眼睑线条略重，双眼皮浅；眉毛细而平，眉尾略微下压。鼻梁窄挺，鼻头小。唇薄，唇色接近肤色，只比皮肤深一点。面部不施浓妆，腮红压在颧骨下方。',
  '',
  '【发丝与服装】',
  '头发拆成前发、后发与两侧侧发三组，前发盖住额头约三分之一，留出眉毛；侧发垂到锁骨；后发铺满背部到腰。发饰是一枚深绿色发夹，别在左侧鬓角。上身为米白立领衬衫，外搭深墨绿短外套，袖口挽到小臂；下身为深灰百褶裙，长度到膝；鞋为黑色皮鞋。',
  '',
  '【表情与口型】',
  '表情与口型作为同一张主视图内的部件语义描述，不拆成多张参考图：闭眼时上眼睑压到睫毛根，不要整块涂黑；张嘴时上下唇分开约两指宽，露出一点牙齿与舌头。后续分层需能单独拆出眼睛与嘴部图层。',
  '',
  '【背景与输出】',
  '透明背景，不画地面与投影，人物边缘留一圈干净的过渡。输出单张主视图，长边不小于 2048 像素，人物完整不出血。手部与袖口的关系要画清楚，手腕与小臂的转折看得见，方便后面单独拆层。'
].join('\n')

const BOARD_PROMPT_HANDS = BOARD_PROMPT_BASE.replace(
  '正面全身，站姿，双脚并拢，双臂自然垂在身侧，双手完整露在画面里。人物居中，头顶留出约八分之一空白，脚底留出约三十分之一。构图画成平视，肩线与地面保持平行，左右尽量对称，方便后面翻转复用。',
  '正面全身，站姿，双脚并拢。双臂自然垂在身侧，双手完整露出并放在身体两侧空处，手腕与袖口之间留出一段空隙，不被袖子盖住。人物居中，头顶留出约八分之一空白，脚底留出约三十分之一。平视构图，肩线与地面保持平行。'
).replace(
  '上身为米白立领衬衫，外搭深墨绿短外套，袖口挽到小臂；下身为深灰百褶裙，长度到膝；鞋为黑色皮鞋。',
  '上身为米白立领衬衫，外搭深墨绿短外套，袖口挽到小臂上端，露出整段手腕与前臂的转折；下身为深灰百褶裙，长度到膝；鞋为黑色皮鞋。'
)

function contextSection(text: string, id: string): string | null {
  const match = new RegExp(`^## ${id}\\n([\\s\\S]*?)(?=\\n\\n## |$)`, 'm').exec(text)
  const value = match?.[1]?.trim() ?? ''
  return value.length === 0 || value === '(none)' ? null : value
}

/** 角色板提示词只对遮挡反馈改两节，其余分节保持原样以便差异折叠。 */
function boardPromptMock(request: ChatRequest): ChatResult | null {
  if (!systemText(request).includes(BOARD_PROMPT_POLICY)) return null
  const feedback = contextSection(chatPromptText(request), 'feedback') ?? ''
  const occluded = feedback.includes('挡住') || feedback.includes('遮挡') || feedback.includes('袖子')
  return finalMockResult(request, {
    schemaVersion: 'live2d-board-prompt/1',
    prompt: occluded ? BOARD_PROMPT_HANDS : BOARD_PROMPT_BASE
  })
}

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

function allUserText(request: ChatRequest): string {
  return request.messages
    .filter((message) => message.role === 'user')
    .map(messageText)
    .join('\n')
}

function lineValueFromText(text: string, key: string): string | null {
  const match = new RegExp(`^${key}=(.*)$`, 'm').exec(text)
  return match === null ? null : (match[1] ?? '').trim()
}

function optionalLine(text: string, key: string): string | null {
  const value = lineValueFromText(text, key)
  return value === null || value === '(none)' ? null : value
}

function listLine(text: string, key: string): string[] {
  const value = optionalLine(text, key)
  if (value === null) return []
  return value
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

function numberLine(text: string, key: string): number | null {
  const value = optionalLine(text, key)
  if (value === null) return null
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

interface MockSettledNotice {
  status: string
  schema: string
  result: Record<string, unknown> | null
}

function settledChildNotices(request: ChatRequest): MockSettledNotice[] {
  const notices: MockSettledNotice[] = []
  for (const message of request.messages) {
    if (message.role !== 'user') continue
    const text = messageText(message)
    for (const line of text.split('\n')) {
      if (!line.startsWith('[child settled]')) continue
      const status = /status=(\S+)/.exec(line)?.[1] ?? 'unknown'
      const schema = /schema=(\S+)/.exec(line)?.[1] ?? 'unknown'
      let result: Record<string, unknown> | null = null
      const marker = line.indexOf('result=')
      if (marker >= 0) {
        try {
          const parsed = JSON.parse(line.slice(marker + 'result='.length)) as unknown
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            result = parsed as Record<string, unknown>
          }
        } catch {
          result = null
        }
      }
      notices.push({ status, schema, result })
    }
  }
  return notices
}

function toolCallsResult(
  request: ChatRequest,
  calls: Array<{ name: string; arguments: Record<string, unknown> }>
): ChatResult {
  // 调用 id 必须跨轮唯一：同一 run 内重复 callId 会被运行时按重放结果处理，无法推进新的 dispatch。
  const base = request.messages.length + 1
  return {
    text: '',
    model: request.model ?? 'mock-chat',
    providerRequestId: null,
    usage: { inputTokens: 0, outputTokens: 0 },
    toolCalls: calls.map((call, index) => ({
      id: `call_mock_${base}_${index + 1}_${call.name.replace(/[^a-z0-9]/gi, '_')}`,
      name: call.name,
      argumentsJson: JSON.stringify(call.arguments)
    }))
  }
}

function dispatchedDefinition(request: ChatRequest, definitionId: string): boolean {
  return toolResultRecords(request).some((record) => record['definitionId'] === definitionId)
}

const LAYER_ANALYZE_ID = 'live2d.layers.analyze'
const LAYER_SCRIPT_ID = 'live2d.layers.script'
const LAYER_VERIFY_ID = 'live2d.layers.verify'
const LAYER_DEFINITION_VERSION = '1.0.0'
const RIG_ANALYZE_ID = 'live2d.rig.analyze'
const RIG_EDIT_ID = 'live2d.rig.edit'
const RIG_VERIFY_ID = 'live2d.rig.verify'
const RIG_DEFINITION_VERSION = '1.0.0'

interface MockDispatchTarget {
  definitionId: string
  definitionVersion: string
  nodeType: 'agent' | 'validator'
  writesCandidate: boolean
  label: string
}

function dispatchCall(
  target: MockDispatchTarget,
  task: string,
  context: Record<string, unknown>
): { name: string; arguments: Record<string, unknown> } {
  return {
    name: 'orchestration.dispatch',
    arguments: {
      nodeType: target.nodeType,
      definitionId: target.definitionId,
      definitionVersion: target.definitionVersion,
      label: target.label,
      task,
      writesCandidate: target.writesCandidate,
      context
    }
  }
}

function layerMockContext(request: ChatRequest): Record<string, unknown> | null {
  const text = allUserText(request)
  const projectVersionId = optionalLine(text, 'projectVersionId')
  const documentId = optionalLine(text, 'documentId')?.split(/\s+/)[0] ?? null
  const intent = optionalLine(text, 'intent')
  const baseRowVersion = numberLine(text, 'baseRowVersion')
  const baseContentHash = optionalLine(text, 'baseContentHash')
  const targetLayerIds = listLine(text, 'targetLayerIds')
  if (
    projectVersionId === null ||
    documentId === null ||
    intent === null ||
    baseRowVersion === null ||
    baseContentHash === null ||
    targetLayerIds.length === 0
  ) {
    return null
  }
  return {
    projectVersionId,
    documentId,
    documentKind: 'layers',
    intent,
    selectionMaskAssetId: optionalLine(text, 'selectionMaskAssetId'),
    selectionLayerId: optionalLine(text, 'selectionLayerId'),
    targetLayerIds,
    baseRowVersion,
    baseContentHash
  }
}

function layerMockOperations(context: Record<string, unknown>): Array<Record<string, unknown>> {
  const targetLayerIds = Array.isArray(context.targetLayerIds)
    ? context.targetLayerIds.filter((entry): entry is string => typeof entry === 'string')
    : []
  const first = targetLayerIds[0]
  if (first === undefined) return []
  return [{ type: 'rename_layer', layerId: first, name: 'AI 优化图层' }]
}

/** 图层协调者按阶段派发分析、脚本与验证子 run，并从脚本结果汇总最终提案。 */
function layerOptimizeMock(request: ChatRequest): ChatResult | null {
  const context = layerMockContext(request)
  if (context === null) return null
  if (!toolAvailable(request, 'orchestration.dispatch')) return null
  const notices = settledChildNotices(request)
  const analyses = notices.filter(
    (notice) => notice.schema === 'live2d-layer-analysis/1' && notice.status === 'completed'
  ).length
  const scriptNotices = notices.filter((notice) => notice.schema === 'live2d-layer-script/1')
  const scriptCompleted = scriptNotices.some((notice) => notice.status === 'completed')
  const scriptFailed = scriptNotices.some((notice) => notice.status !== 'completed')
  const verifies = notices.filter(
    (notice) => notice.schema === 'live2d-layer-verification/1' && notice.status === 'completed'
  ).length
  const operations = layerMockOperations(context)
  const analyzeTarget: MockDispatchTarget = {
    definitionId: LAYER_ANALYZE_ID,
    definitionVersion: LAYER_DEFINITION_VERSION,
    nodeType: 'agent',
    writesCandidate: false,
    label: 'layer analyst'
  }
  if (analyses < 3) {
    if (!dispatchedDefinition(request, LAYER_ANALYZE_ID)) {
      return toolCallsResult(request, [
        dispatchCall(analyzeTarget, '分析图层结构', context),
        {
          ...dispatchCall(analyzeTarget, '分析视觉差异', context),
          arguments: {
            ...dispatchCall(analyzeTarget, '分析视觉差异', context).arguments,
            label: 'visual analyst'
          }
        },
        {
          ...dispatchCall(analyzeTarget, '分析选区覆盖', context),
          arguments: {
            ...dispatchCall(analyzeTarget, '分析选区覆盖', context).arguments,
            label: 'selection analyst'
          }
        }
      ])
    }
    return {
      text: '',
      model: request.model ?? 'mock-chat',
      providerRequestId: null,
      usage: { inputTokens: 0, outputTokens: 0 }
    }
  }
  const scriptTarget: MockDispatchTarget = {
    definitionId: LAYER_SCRIPT_ID,
    definitionVersion: LAYER_DEFINITION_VERSION,
    nodeType: 'agent',
    writesCandidate: true,
    label: 'script author'
  }
  if (!dispatchedDefinition(request, LAYER_SCRIPT_ID)) {
    return toolCallsResult(request, [dispatchCall(scriptTarget, '生成图层脚本候选', context)])
  }
  if (!scriptCompleted && !scriptFailed) {
    return {
      text: '',
      model: request.model ?? 'mock-chat',
      providerRequestId: null,
      usage: { inputTokens: 0, outputTokens: 0 }
    }
  }
  if (!scriptFailed && verifies < 2) {
    if (!dispatchedDefinition(request, LAYER_VERIFY_ID)) {
      const verifyContext = { ...context, operations }
      const verifyTarget: MockDispatchTarget = {
        definitionId: LAYER_VERIFY_ID,
        definitionVersion: LAYER_DEFINITION_VERSION,
        nodeType: 'validator',
        writesCandidate: false,
        label: 'deterministic verifier'
      }
      return toolCallsResult(request, [
        dispatchCall(verifyTarget, '确定性验证', verifyContext),
        {
          ...dispatchCall(verifyTarget, '视觉验证', verifyContext),
          arguments: {
            ...dispatchCall(verifyTarget, '视觉验证', verifyContext).arguments,
            label: 'visual verifier'
          }
        }
      ])
    }
    return {
      text: '',
      model: request.model ?? 'mock-chat',
      providerRequestId: null,
      usage: { inputTokens: 0, outputTokens: 0 }
    }
  }
  const script = scriptNotices.find((notice) => notice.status === 'completed')?.result ?? null
  const previewAssetIds = Array.isArray(script?.['previewAssetIds'])
    ? (script['previewAssetIds'] as string[]).filter((entry): entry is string => typeof entry === 'string')
    : []
  return finalMockResult(request, {
    intent: context.intent,
    operations,
    evidence: {
      summary: scriptFailed ? '图层脚本失败，未生成可应用改动' : '图层操作已通过确定性检查',
      previewAssetIds
    }
  })
}

function layerScriptMock(request: ChatRequest): ChatResult | null {
  const context = layerMockContext(request)
  if (context === null) return null
  const operations = layerMockOperations(context)
  const preview = toolResultRecords(request).find(
    (record) => record['schemaVersion'] === 'live2d-layer-preview/1'
  )
  if (preview === undefined) {
    if (!toolAvailable(request, 'layer.preview')) return null
    return toolCallsResult(request, [
      { name: 'layer.preview', arguments: { documentId: context.documentId, operations } }
    ])
  }
  const previewAssetIds = [preview['beforeAssetId'], preview['afterAssetId']].filter(
    (entry): entry is string => typeof entry === 'string'
  )
  return finalMockResult(request, {
    schemaVersion: 'live2d-layer-script/1',
    operations,
    previewAssetIds,
    summary: '图层脚本与预览完成'
  })
}

function layerAnalyzeMock(request: ChatRequest): ChatResult {
  return finalMockResult(request, {
    schemaVersion: 'live2d-layer-analysis/1',
    findings: [{ category: 'visual', detail: '图层顺序与选区边界可核对', confidence: 0.8 }],
    summary: '分析完成'
  })
}

function layerVerifyMock(request: ChatRequest): ChatResult {
  return finalMockResult(request, {
    schemaVersion: 'live2d-layer-verification/1',
    passed: true,
    checks: [{ id: 'operations.valid', status: 'pass', message: '操作未触碰锁定图层' }],
    visualDelta: { changedAreaRatio: 0.01, edgesContinuous: true, observed: '预览边界连续' },
    summary: '验证通过'
  })
}

function rigMockContext(request: ChatRequest): Record<string, unknown> | null {
  const text = allUserText(request)
  const projectVersionId = optionalLine(text, 'projectVersionId')
  const documentId = optionalLine(text, 'documentId')?.split(/\s+/)[0] ?? null
  const intent = optionalLine(text, 'intent')
  const baseRowVersion = numberLine(text, 'baseRowVersion')
  const baseContentHash = optionalLine(text, 'baseContentHash')
  if (
    projectVersionId === null ||
    documentId === null ||
    intent === null ||
    baseRowVersion === null ||
    baseContentHash === null
  ) {
    return null
  }
  return {
    projectVersionId,
    documentId,
    documentKind: 'rig',
    intent,
    targetPartIds: listLine(text, 'targetPartIds'),
    baseRowVersion,
    baseContentHash
  }
}

function rigMockOperations(request: ChatRequest): Array<Record<string, unknown>> {
  const text = allUserText(request)
  const parameter = /^parameter=(\S+)/m.exec(text)?.[1]
  if (parameter === undefined || parameter.length === 0) return []
  return [{ type: 'set_parameter', parameterId: parameter, min: -1, max: 1, defaultValue: 0 }]
}

function rigPreviewAssetIdsOf(record: Record<string, unknown> | undefined): string[] {
  if (record === undefined) return []
  const before = Array.isArray(record['beforeAssetIds']) ? record['beforeAssetIds'] : []
  const after = Array.isArray(record['afterAssetIds']) ? record['afterAssetIds'] : []
  return [...before, ...after].filter((entry): entry is string => typeof entry === 'string')
}

/** 绑定协调者派发分析、编辑与验证子 run，并从编辑与验证结果组装提案。 */
function rigOptimizeMock(request: ChatRequest): ChatResult | null {
  const context = rigMockContext(request)
  if (context === null) return null
  if (!toolAvailable(request, 'orchestration.dispatch')) return null
  const notices = settledChildNotices(request)
  const analyses = notices.filter(
    (notice) => notice.schema === 'live2d-rig-analysis/1' && notice.status === 'completed'
  ).length
  const edits = notices.filter((notice) => notice.schema === 'live2d-rig-edit/1')
  const editCompleted = edits.some((notice) => notice.status === 'completed')
  const editFailed = edits.some((notice) => notice.status !== 'completed')
  const verifies = notices.filter(
    (notice) => notice.schema === 'live2d-rig-verification/1' && notice.status === 'completed'
  ).length
  const empty: ChatResult = {
    text: '',
    model: request.model ?? 'mock-chat',
    providerRequestId: null,
    usage: { inputTokens: 0, outputTokens: 0 }
  }
  const analyzeTarget: MockDispatchTarget = {
    definitionId: RIG_ANALYZE_ID,
    definitionVersion: RIG_DEFINITION_VERSION,
    nodeType: 'agent',
    writesCandidate: false,
    label: 'rig analyst'
  }
  if (analyses < 2) {
    if (!dispatchedDefinition(request, RIG_ANALYZE_ID)) {
      return toolCallsResult(request, [
        dispatchCall(analyzeTarget, '分析绑定结构', context),
        {
          ...dispatchCall(analyzeTarget, '分析层级兼容性', context),
          arguments: {
            ...dispatchCall(analyzeTarget, '分析层级兼容性', context).arguments,
            label: 'visual analyst'
          }
        }
      ])
    }
    return empty
  }
  const editTarget: MockDispatchTarget = {
    definitionId: RIG_EDIT_ID,
    definitionVersion: RIG_DEFINITION_VERSION,
    nodeType: 'agent',
    writesCandidate: true,
    label: 'rig editor'
  }
  if (!dispatchedDefinition(request, RIG_EDIT_ID)) {
    return toolCallsResult(request, [dispatchCall(editTarget, '生成绑定操作候选', context)])
  }
  if (!editCompleted && !editFailed) return empty
  const editor = edits.find((notice) => notice.status === 'completed')?.result ?? null
  const operations =
    Array.isArray(editor?.['operations']) && editor['operations'].length > 0
      ? (editor['operations'] as Array<Record<string, unknown>>)
      : rigMockOperations(request)
  if (!editFailed && verifies < 2) {
    if (!dispatchedDefinition(request, RIG_VERIFY_ID)) {
      const verifyContext = { ...context, operations }
      const verifyTarget: MockDispatchTarget = {
        definitionId: RIG_VERIFY_ID,
        definitionVersion: RIG_DEFINITION_VERSION,
        nodeType: 'validator',
        writesCandidate: false,
        label: 'probe validator'
      }
      return toolCallsResult(request, [
        dispatchCall(verifyTarget, '验证绑定探针', verifyContext),
        {
          ...dispatchCall(verifyTarget, '验证绑定视觉', verifyContext),
          arguments: {
            ...dispatchCall(verifyTarget, '验证绑定视觉', verifyContext).arguments,
            label: 'visual verifier'
          }
        }
      ])
    }
    return empty
  }
  const previewIds = notices
    .filter((notice) => notice.schema === 'live2d-rig-verification/1')
    .flatMap((notice) => rigPreviewAssetIdsOf(notice.result ?? undefined))
  return finalMockResult(request, {
    intent: context.intent,
    operations,
    evidence: {
      summary: editFailed ? '绑定编辑失败，未生成可应用改动' : '参数范围与部件层级已通过绑定预览验证',
      previewAssetIds: [...new Set(previewIds)],
      binderEvidence: { needsRebind: false }
    }
  })
}

function rigAnalyzeMock(request: ChatRequest): ChatResult {
  return finalMockResult(request, {
    schemaVersion: 'live2d-rig-analysis/1',
    findings: [{ category: 'rig', detail: '参数范围与部件层级可核对', confidence: 0.8 }],
    summary: '分析完成'
  })
}

function rigEditMock(request: ChatRequest): ChatResult | null {
  const context = rigMockContext(request)
  if (context === null) return null
  const documentId = context.documentId as string
  const operations = rigMockOperations(request)
  const records = toolResultRecords(request)
  const read = records.find((record) => record['schemaVersion'] === 'live2d-rig-summary/1')
  if (read === undefined) {
    if (!toolAvailable(request, 'rig.read_state')) return null
    return toolCallsResult(request, [{ name: 'rig.read_state', arguments: { documentId } }])
  }
  const preview = records.find((record) => record['schemaVersion'] === 'live2d-rig-preview/1')
  if (preview === undefined) {
    if (!toolAvailable(request, 'rig.preview_proposals')) return null
    return toolCallsResult(request, [
      { name: 'rig.preview_proposals', arguments: { documentId, operations } }
    ])
  }
  return finalMockResult(request, {
    schemaVersion: 'live2d-rig-edit/1',
    operations,
    previewAssetIds: rigPreviewAssetIdsOf(preview),
    summary: '已生成类型化绑定操作'
  })
}

function rigVerifyMock(request: ChatRequest): ChatResult | null {
  const context = rigMockContext(request)
  if (context === null) return null
  const documentId = context.documentId as string
  const text = allUserText(request)
  let operations = rigMockOperations(request)
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{"operations":')) continue
    try {
      const parsed = JSON.parse(trimmed) as { operations?: unknown }
      if (Array.isArray(parsed.operations)) {
        operations = parsed.operations as Array<Record<string, unknown>>
      }
    } catch {
      // 非 JSON 的提案投影不参与模拟验证；继续使用文档参数推导的操作。
    }
  }
  const records = toolResultRecords(request)
  const read = records.find((record) => record['schemaVersion'] === 'live2d-rig-summary/1')
  if (read === undefined) {
    if (!toolAvailable(request, 'rig.read_state')) return null
    return toolCallsResult(request, [{ name: 'rig.read_state', arguments: { documentId } }])
  }
  const preview = records.find((record) => record['schemaVersion'] === 'live2d-rig-preview/1')
  if (preview === undefined) {
    if (!toolAvailable(request, 'rig.preview_proposals')) return null
    return toolCallsResult(request, [
      { name: 'rig.preview_proposals', arguments: { documentId, operations } }
    ])
  }
  return finalMockResult(request, {
    schemaVersion: 'live2d-rig-verification/1',
    passed: true,
    checks: [{ id: 'preview.rendered', status: 'pass', message: '前后预览可用' }],
    previewAssetIds: rigPreviewAssetIdsOf(preview),
    summary: '绑定探针通过'
  })
}

export function live2dMockResponse(request: ChatRequest): ChatResult | null {
  const policy = systemText(request)
  if (policy.includes(VISION_POLICY)) return visionAuditMock(request)
  if (policy.includes(READY_ART_POLICY)) return readyArtMock(request)
  if (policy.includes(BOARD_PROMPT_POLICY)) return boardPromptMock(request)
  if (policy.includes(LAYER_COORDINATOR_POLICY)) return layerOptimizeMock(request)
  if (policy.includes('You are the Live2D layer script author')) return layerScriptMock(request)
  if (policy.includes('You are a read-only Live2D layer analyst')) return layerAnalyzeMock(request)
  if (policy.includes('You are a read-only Live2D layer verifier')) return layerVerifyMock(request)
  if (policy.includes(RIG_COORDINATOR_POLICY)) return rigOptimizeMock(request)
  if (policy.includes('You are the Live2D rig editor')) return rigEditMock(request)
  if (policy.includes('You are a read-only Live2D rig analyst')) return rigAnalyzeMock(request)
  if (policy.includes('You are a read-only Live2D rig verifier')) return rigVerifyMock(request)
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
