import { staticToolUI } from '../operations/presentation'
import { z } from 'zod'
import { AgentRuntimeError } from '../agent/errors'
import {
  AGENT_TOOL_CONTRACT_OUTPUT_LIMIT,
  defineTool,
  type ToolContext,
  type ToolHandle
} from '../tools/definition'
import type { SkillRuntime } from './runtime'
import type { LoadedSkill } from './types'

/** 单次参考读取的硬上限；与 Skill 自身限额、剩余上下文预算取最小后生效。 */
const MAX_REFERENCE_OUTPUT_BYTES = AGENT_TOOL_CONTRACT_OUTPUT_LIMIT

export const skillReadReferenceInputSchema = z
  .object({
    skillId: z.string().min(1).max(64),
    path: z.string().min(1).max(128)
  })
  .strict()

export type SkillReadReferenceInput = z.infer<typeof skillReadReferenceInputSchema>

export const skillReadReferenceOutputSchema = z
  .object({
    text: z.string(),
    truncated: z.boolean(),
    bytes: z.number().int().min(0)
  })
  .strict()

export type SkillReadReferenceOutput = z.infer<typeof skillReadReferenceOutputSchema>

export const skillReadInstructionsInputSchema = z
  .object({
    skillId: z.string().min(1).max(64)
  })
  .strict()

export type SkillReadInstructionsInput = z.infer<typeof skillReadInstructionsInputSchema>

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

/** 注册表按 `JSON.stringify(output)` 的信封字节数判定上限，而不是正文字节数。 */
function serializedBytes(text: string, truncated: boolean, bytes: number): number {
  return Buffer.byteLength(JSON.stringify({ text, truncated, bytes }), 'utf8')
}

/** 截断只落在码点边界：退到切片首字节对应的前导字节，避免解码出替换字符。 */
function truncateToBytes(text: string, maxBytes: number): string {
  const bytes = utf8Encoder.encode(text)
  if (bytes.byteLength <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
  return utf8Decoder.decode(bytes.subarray(0, end))
}

/**
 * JSON 转义会放大正文（引号、反斜杠、控制字符），只按正文字节截断仍可能超出注册表上限。
 * 在原始字节截断之后再按码点二分收缩，找到信封不超过上限的最长前缀；空串必然满足，
 * 因此循环总会收敛。按码点切片避免把代理对切成孤立码元。
 */
function fitEnvelope(text: string, bytes: number): string {
  if (serializedBytes(text, true, bytes) <= MAX_REFERENCE_OUTPUT_BYTES) return text
  const points = Array.from(text)
  let low = 0
  let high = points.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    const candidate = points.slice(0, middle).join('')
    if (serializedBytes(candidate, true, bytes) <= MAX_REFERENCE_OUTPUT_BYTES) low = middle
    else high = middle - 1
  }
  return low === points.length ? text : points.slice(0, low).join('')
}

function boundedSkillText(
  text: string,
  maxBytes: number,
  remainingContextTokens: number
): SkillReadReferenceOutput {
  const bytes = utf8Encoder.encode(text).byteLength
  const cap = Math.min(maxBytes, Math.max(0, remainingContextTokens * 3), MAX_REFERENCE_OUTPUT_BYTES)
  if (cap === 0) return { text: '', truncated: true, bytes }
  const capped = bytes <= cap ? text : truncateToBytes(text, cap)
  if (bytes <= cap && serializedBytes(text, false, bytes) <= MAX_REFERENCE_OUTPUT_BYTES) {
    return { text, truncated: false, bytes }
  }
  return { text: fitEnvelope(capped, bytes), truncated: true, bytes }
}

/** 模型常直接复用上下文里的 id@version；两者都精确匹配时才选择同一个已加载 Skill。 */
function activeSkillOf(skills: readonly LoadedSkill[], skillId: string): LoadedSkill | null {
  const separator = skillId.lastIndexOf('@')
  const id = separator > 0 ? skillId.slice(0, separator) : skillId
  const version = separator > 0 ? skillId.slice(separator + 1) : null
  if (id.length === 0 || version === '') return null
  return (
    skills.find(
      (candidate) =>
        candidate.id === id &&
        (version === null || candidate.version === version) &&
        candidate.status === 'active' &&
        candidate.invocation?.model !== false
    ) ?? null
  )
}

/**
 * 读取 Skill 声明的参考正文。全文按剩余上下文预算截断：预算不足时返回空片段并标记截断，
 * 而不是把超限内容写进下一步的历史。
 */
export function createSkillReadReferenceTool(
  runtime: SkillRuntime,
  skills: readonly LoadedSkill[]
): ToolHandle {
  return defineTool({
    id: 'skill.read_reference',
    ui: staticToolUI('read', '查看 Skill 参考'),
    version: '1.0.0',
    description: '读取已加载 Skill 中声明的参考文件；超出剩余上下文预算的尾部会被截断并标记。',
    inputSchema: skillReadReferenceInputSchema,
    outputSchema: skillReadReferenceOutputSchema,
    sideEffect: 'read',
    approval: 'never',
    timeoutMs: 5000,
    maxOutputBytes: MAX_REFERENCE_OUTPUT_BYTES,
    concurrency: 'safe',
    execute: async (
      input: SkillReadReferenceInput,
      context: ToolContext
    ): Promise<SkillReadReferenceOutput> => {
      const skill = activeSkillOf(skills, input.skillId)
      if (!skill) {
        throw new AgentRuntimeError('SKILL_NOT_FOUND', { skillId: input.skillId })
      }
      const text = await runtime.readReference(skill, input.path)
      return boundedSkillText(text, skill.limits.maxReferenceBytes, context.budget.remainingContextTokens)
    }
  })
}

/** 指令正文按需读取；清单只暴露名称、描述和参考路径，避免静态全文挤占每步上下文。 */
export function createSkillReadInstructionsTool(
  runtime: SkillRuntime,
  skills: readonly LoadedSkill[]
): ToolHandle {
  return defineTool({
    id: 'skill.read_instructions',
    ui: staticToolUI('read', '查看 Skill 指令'),
    version: '1.0.0',
    description: '读取已加载 Skill 的完整操作指令；在需要执行该 Skill 时调用。',
    inputSchema: skillReadInstructionsInputSchema,
    outputSchema: skillReadReferenceOutputSchema,
    sideEffect: 'read',
    approval: 'never',
    timeoutMs: 5000,
    maxOutputBytes: MAX_REFERENCE_OUTPUT_BYTES,
    concurrency: 'safe',
    execute: async (
      input: SkillReadInstructionsInput,
      context: ToolContext
    ): Promise<SkillReadReferenceOutput> => {
      const skill = activeSkillOf(skills, input.skillId)
      if (!skill) {
        throw new AgentRuntimeError('SKILL_NOT_FOUND', { skillId: input.skillId })
      }
      const text = await runtime.readInstructions(skill)
      return boundedSkillText(text, Number.MAX_SAFE_INTEGER, context.budget.remainingContextTokens)
    }
  })
}
