import { z } from 'zod'
import { AgentRuntimeError } from '../contracts'
import { defineTool, type ToolContext, type ToolHandle } from '../tools/definition'
import type { SkillRuntime } from './runtime'
import type { LoadedSkill } from './types'

/** 单次参考读取的硬上限；与 Skill 自身限额、剩余上下文预算取最小后生效。 */
const MAX_REFERENCE_OUTPUT_BYTES = 262_144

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

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

/** 截断只落在码点边界：退到切片首字节对应的前导字节，避免解码出替换字符。 */
function truncateToBytes(text: string, maxBytes: number): string {
  const bytes = utf8Encoder.encode(text)
  if (bytes.byteLength <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
  return utf8Decoder.decode(bytes.subarray(0, end))
}

/**
 * 读取 Skill 声明的参考正文。全文按剩余上下文预算截断：预算不足时返回空片段并标记截断，
 * 而不是把超限内容写进下一步的历史。
 */
export function createSkillReadReferenceTool(
  runtime: SkillRuntime,
  skills: readonly LoadedSkill[]
): ToolHandle {
  return defineTool(
    {
      id: 'skill.read_reference',
      version: '1.0.0',
      description: '读取已加载 Skill 中声明的参考文件；超出剩余上下文预算的尾部会被截断并标记。',
      inputSchema: skillReadReferenceInputSchema,
      outputSchema: skillReadReferenceOutputSchema,
      parametersJson: {
        type: 'object',
        properties: {
          skillId: { type: 'string', description: '本次运行已加载的 Skill id' },
          path: { type: 'string', description: 'Skill 清单中声明的参考文件路径' }
        },
        required: ['skillId', 'path'],
        additionalProperties: false
      },
      sideEffect: 'read',
      approval: 'never',
      proof: 'none',
      timeoutMs: 5000,
      maxOutputBytes: MAX_REFERENCE_OUTPUT_BYTES,
      concurrency: 'safe'
    },
    async (input: SkillReadReferenceInput, context: ToolContext): Promise<SkillReadReferenceOutput> => {
      const skill = skills.find(
        (candidate) => candidate.id === input.skillId && candidate.status === 'active'
      )
      if (!skill) {
        throw new AgentRuntimeError('SKILL_NOT_FOUND', { skillId: input.skillId })
      }
      const text = await runtime.readReference(skill, input.path)
      const bytes = utf8Encoder.encode(text).byteLength
      const cap = Math.min(
        skill.limits.maxReferenceBytes,
        Math.max(0, context.budget.remainingContextTokens * 3),
        MAX_REFERENCE_OUTPUT_BYTES
      )
      if (cap === 0) return { text: '', truncated: true, bytes }
      if (bytes <= cap) return { text, truncated: false, bytes }
      return { text: truncateToBytes(text, cap), truncated: true, bytes }
    }
  )
}
