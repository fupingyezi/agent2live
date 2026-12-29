import { hashCanonical, type AgentChildResultOutput, type AgentProposalOutput } from '@agent2live/contracts'
import type { AgentOutputIssue } from '../output/types'
import type { NonPipelineAgentDefinition } from '../agent/definitions'
import type { ProviderChatResult } from '../ports/provider'
import type { AgentState, LoopOutcome } from './types'

export const OUTPUT_CONTINUATION_PROMPT = [
  'Your previous response reached the Provider output limit.',
  'Continue the same JSON value exactly where it stopped.',
  'Do not repeat the prefix. Do not include markdown, commentary or a new explanation.',
  'If you were forming a tool call, return a smaller, complete tool call instead.'
].join(' ')

/** 续写重复累计前缀时保留一份，避免拼成两个 JSON 对象。 */
export function mergeContinuation(prefix: string, suffix: string): string {
  if (prefix.length === 0) return suffix
  if (suffix.startsWith(prefix)) return suffix
  return prefix + suffix
}

/** 模型常把 JSON 包进说明或代码围栏；先试整段，再退化为首个 `{` 到最后一个 `}` 的切片。 */
function outputCandidates(text: string): string[] {
  const trimmed = text.trim()
  const candidates = [trimmed]
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1))
  return candidates
}

/** 模型可见 issue 列表只保留前 20 条并截断消息，避免把整份 zod 错误塞进上下文。 */
function issueList(
  issues: readonly { path: PropertyKey[]; code: string; message: string }[]
): AgentOutputIssue[] {
  return issues.slice(0, 20).map((issue) => ({
    path: issue.path.length > 0 ? issue.path.map(String).join('.') : '$',
    code: issue.code,
    message: issue.message.slice(0, 500)
  }))
}

/** 空文本或非法 JSON 使用固定 issue，供截断识别与修复提示共用。 */
function invalidJsonIssue(): AgentOutputIssue {
  return {
    path: '$',
    code: 'invalid_json',
    message: 'Return one complete JSON object without markdown or surrounding text.'
  }
}

interface BraceScan {
  depth: number
  inString: boolean
  escaped: boolean
}

function nextBraceScan(scan: BraceScan, character: string): BraceScan {
  if (scan.inString) {
    if (scan.escaped) return { ...scan, escaped: false }
    if (character === '\\') return { ...scan, escaped: true }
    if (character === '"') return { ...scan, inString: false }
    return scan
  }
  if (character === '"') return { ...scan, inString: true }
  if (character === '{') return { ...scan, depth: scan.depth + 1 }
  if (character === '}') return { ...scan, depth: scan.depth - 1 }
  return scan
}

/**
 * 部分兼容端点不回传 finish_reason；未闭合的 JSON 对象是输出被截断的直接证据，
 * 不能把它当成一次可修复的 schema 违约，否则只会消耗修复轮次后同样失败。
 */
export function outputLooksTruncated(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return false
  let scan: BraceScan = { depth: 0, inString: false, escaped: false }
  for (const character of trimmed) scan = nextBraceScan(scan, character)
  return scan.depth > 0
}

function schemaRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 按 JSON Pointer 路径取字段 schema，供修复消息只携带出错字段的子 schema。 */
function schemaAtPath(root: Record<string, unknown>, path: string): Record<string, unknown> {
  if (path === '$') return root
  let current = root
  for (const segment of path.split('.').filter(Boolean)) {
    // 数组索引按 items 下钻：返回整个数组 schema 会把一条字段错误放大成上千 token。
    if (/^\d+$/.test(segment)) {
      const items = schemaRecord(current.items)
      if (!items) break
      current = items
      continue
    }
    const properties = schemaRecord(current.properties)
    const direct = properties?.[segment]
    const items = schemaRecord(current.items)
    const itemProperty = schemaRecord(items?.properties)?.[segment]
    const next = schemaRecord(direct ?? itemProperty)
    if (next) {
      current = next
      continue
    }
    const branches = [current.oneOf, current.anyOf, current.allOf].find(Array.isArray)
    const branch = Array.isArray(branches)
      ? branches.map(schemaRecord).find((candidate) => {
          const branchProperties = schemaRecord(candidate?.properties)
          return branchProperties?.[segment] !== undefined
        })
      : null
    const branchSchema = schemaRecord(schemaRecord(branch)?.properties)
    const selected = schemaRecord(branchSchema?.[segment])
    if (!selected) break
    current = selected
  }
  return current
}

/** 修复消息同时给出 issue 与相关字段 schema，模型无需重新阅读完整输出契约。 */
export function repairMessage(
  issues: readonly AgentOutputIssue[],
  jsonSchema: Record<string, unknown>
): string {
  const fieldSchemas = Object.fromEntries(
    issues.map((issue) => [issue.path, schemaAtPath(jsonSchema, issue.path)])
  )
  return [
    'Your previous response did not satisfy the required output contract.',
    'Return ONLY one corrected JSON object. Do not include reasoning, markdown, or commentary.',
    `Issues: ${JSON.stringify(issues)}`,
    `Field schemas: ${JSON.stringify(fieldSchemas)}`
  ].join('\n')
}

type CandidateParse =
  | { ok: true; output: AgentProposalOutput | AgentChildResultOutput }
  | { ok: false; issues: AgentOutputIssue[] }

/** 把已校验 payload 封成 proposal 或 child_result 信封，hash 覆盖原始业务载荷。 */
function outputOfPayload(
  definition: NonPipelineAgentDefinition,
  payload: unknown,
  isChild: boolean
): AgentProposalOutput | AgentChildResultOutput {
  if (isChild) {
    return {
      kind: 'child_result',
      resultSchema: definition.proposalSchema,
      resultHash: hashCanonical(payload),
      payload
    }
  }
  return {
    kind: 'proposal',
    proposalSchema: definition.proposalSchema,
    proposalHash: hashCanonical(payload),
    payload
  }
}

function guardIssuesOf(
  issues: readonly { path?: string; code: string; message: string }[]
): AgentOutputIssue[] {
  return issues.slice(0, 20).map((issue) => ({
    path: issue.path || '$',
    code: issue.code,
    message: issue.message.slice(0, 500)
  }))
}

/** 单个候选先严格 JSON.parse，再经过 schema 与动态 outputGuard；后者失败也作为可修复 issue。 */
async function parseCandidate(
  definition: NonPipelineAgentDefinition,
  candidate: string,
  isChild: boolean,
  snapshot: unknown
): Promise<CandidateParse> {
  let value: unknown
  try {
    value = JSON.parse(candidate)
  } catch {
    return { ok: false, issues: [invalidJsonIssue()] }
  }
  const validated = definition.outputSchema.safeParse(value)
  if (!validated.success) return { ok: false, issues: issueList(validated.error.issues) }
  if (definition.outputGuard) {
    const guarded = await definition.outputGuard({ snapshot, value: validated.data })
    if (!guarded.ok) return { ok: false, issues: guardIssuesOf(guarded.issues) }
  }
  return { ok: true, output: outputOfPayload(definition, validated.data, isChild) }
}

/** 按候选顺序尝试解析最终输出，保留最后一次失败 issues 供调用方决定是否修复。 */
export async function parseFinalOutput(
  definition: NonPipelineAgentDefinition,
  text: string,
  isChild: boolean,
  snapshot: unknown,
  allowEmpty = false
): Promise<
  | { ok: true; output: AgentProposalOutput | AgentChildResultOutput | null }
  | { ok: false; code: string; issues: AgentOutputIssue[] }
> {
  const trimmed = text.trim()
  if (trimmed.length === 0) {
    if (isChild || allowEmpty) return { ok: true, output: null }
    return { ok: false, code: 'AGENT_OUTPUT_SCHEMA_INVALID', issues: [invalidJsonIssue()] }
  }
  let lastIssues: AgentOutputIssue[] = []
  for (const candidate of outputCandidates(trimmed)) {
    const parsed = await parseCandidate(definition, candidate, isChild, snapshot)
    if (parsed.ok) return { ok: true, output: parsed.output }
    lastIssues = parsed.issues
  }
  return {
    ok: false,
    code: 'AGENT_OUTPUT_SCHEMA_INVALID',
    issues: lastIssues.length > 0 ? lastIssues : [invalidJsonIssue()]
  }
}

/**
 * 完成守卫在最终输出之前运行一次：拒绝时落一条 durable error 并终止 run，
 * 降级时把失败子 run 列表带回调用方，由输出重封与审计使用。
 */
export async function evaluateCompletionGuard(
  input: AgentState
): Promise<{ ok: true; degradedBy?: string[] } | { ok: false; code: string }> {
  const result = await input.completionGuard?.()
  if (!result) return { ok: true }
  if (result.ok) {
    return result.degradedBy && result.degradedBy.length > 0
      ? { ok: true, degradedBy: result.degradedBy }
      : { ok: true }
  }
  await input.emitter.emit({ kind: 'error', code: result.code, retryable: false, details: result.details })
  return { ok: false, code: result.code }
}

/** 内容审查拒绝是稳定失败：provider 未抛错时也按专属错误码收敛。 */
export async function finishReasonFailure(
  input: AgentState,
  response: ProviderChatResult
): Promise<LoopOutcome | null> {
  if (response.finishReason !== 'content_filter') return null
  await input.emitter.emit({ kind: 'error', code: 'PROVIDER_CONTENT_FILTERED', retryable: false })
  return { status: 'failed', code: 'PROVIDER_CONTENT_FILTERED' }
}
