import { hashCanonical } from '@agent2live/contracts'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { z } from 'zod'

/**
 * 输出契约的编译结果。
 * schemaHash 绑定提案文本与生成的 JSON Schema，运行时据此校验模型输出是否对应当前契约。
 */
export interface CompiledOutputContract {
  schemaHash: string
  jsonSchema: Record<string, unknown>
  promptText: string
}

/**
 * 把 zod schema 编译成供模型消费的输出契约。
 * 生成的 JSON Schema 展开 $ref，避免模型看到引用符号；promptText 明确要求只返回一个 JSON 对象。
 * schemaHash 覆盖提案与 schema 两边，任一侧变化都会得到新的 hash。
 */
export function compileOutputContract(
  schema: z.ZodType<unknown>,
  proposalSchema: string
): CompiledOutputContract {
  const jsonSchema = zodToJsonSchema(schema, {
    target: 'jsonSchema7',
    $refStrategy: 'none'
  }) as Record<string, unknown>
  const schemaHash = hashCanonical({ proposalSchema, jsonSchema })
  const promptText = [
    'Return exactly one JSON object and no markdown, commentary, or surrounding text.',
    `proposalSchema: ${proposalSchema}`,
    'The object must satisfy this JSON Schema:',
    JSON.stringify(jsonSchema, null, 2)
  ].join('\n')
  return { schemaHash, jsonSchema, promptText }
}
