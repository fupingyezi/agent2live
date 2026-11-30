import { hashCanonical } from '@agent2live/contracts'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { z } from 'zod'

export interface CompiledOutputContract {
  schemaHash: string
  jsonSchema: Record<string, unknown>
  promptText: string
}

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
