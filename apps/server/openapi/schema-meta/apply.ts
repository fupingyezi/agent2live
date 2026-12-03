import { enumValueMeanings } from './enums'
import type { SchemaMeta } from './types'

type JsonSchemaNode = Record<string, unknown>

const CHILD_KEYS = ['properties', 'items', 'anyOf', 'oneOf', 'allOf', 'additionalProperties'] as const

function isRecord(value: unknown): value is JsonSchemaNode {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function enumSignature(values: unknown[]): string {
  return values.map((value) => String(value)).join('|')
}

function renderEnumValues(values: unknown[]): string {
  const signature = enumSignature(values)
  const meanings = enumValueMeanings[signature]
  if (!meanings) throw new Error(`missing enum value meanings: ${signature}`)
  const entries = values.map((value) => {
    const meaning = meanings[String(value)]
    if (!meaning) throw new Error(`missing enum value meaning: ${signature} -> ${String(value)}`)
    return `\`${String(value)}\` ${meaning}`
  })
  return `取值：${entries.join('；')}。`
}

function withEnumValues(description: string | undefined, values: unknown[]): string {
  const list = renderEnumValues(values)
  return description ? `${description}。${list}` : list
}

function notFound(path: string): Error {
  return new Error(`schema meta path not found: ${path}`)
}

function resolvePath(schema: JsonSchemaNode, path: string): JsonSchemaNode {
  let cursor: unknown = schema
  for (const segment of path.split('.')) {
    if (Array.isArray(cursor)) {
      const index = Number(segment)
      if (!Number.isInteger(index) || !isRecord(cursor[index])) throw notFound(path)
      cursor = cursor[index]
      continue
    }
    if (!isRecord(cursor)) throw notFound(path)
    const properties = cursor.properties
    if (isRecord(properties) && isRecord(properties[segment])) {
      cursor = properties[segment]
      continue
    }
    if (!(segment in cursor)) throw notFound(path)
    cursor = cursor[segment]
  }
  if (!isRecord(cursor)) throw notFound(path)
  return cursor
}

function refTargetName(ref: string): string | null {
  const prefix = '#/components/schemas/'
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : null
}

function describeEnums(node: unknown, definitions: Record<string, JsonSchemaNode>): void {
  if (Array.isArray(node)) {
    for (const child of node) describeEnums(child, definitions)
    return
  }
  if (!isRecord(node)) return
  const description = typeof node.description === 'string' ? node.description : undefined
  if (Array.isArray(node.enum)) {
    node.description = withEnumValues(description, node.enum)
  } else if (typeof node.$ref === 'string') {
    const targetName = refTargetName(node.$ref)
    const target = targetName ? definitions[targetName] : undefined
    if (target && Array.isArray(target.enum)) {
      node.description = withEnumValues(description, target.enum)
    }
  }
  const properties = node.properties
  if (isRecord(properties)) {
    for (const child of Object.values(properties)) describeEnums(child, definitions)
  }
  for (const key of CHILD_KEYS) {
    if (key === 'properties' || !(key in node)) continue
    describeEnums(node[key], definitions)
  }
}

/** 将中文元数据注入全部响应模型；缺失模型元数据或枚举含义时直接报错。 */
export function applySchemaMeta(
  definitions: Record<string, JsonSchemaNode>,
  schemaMeta: Record<string, SchemaMeta>
): void {
  for (const [name, schema] of Object.entries(definitions)) {
    const meta = schemaMeta[name]
    if (!meta) throw new Error(`missing schema meta: ${name}`)
    schema.title = meta.title
    schema.description = meta.description
    if (meta.example !== undefined) schema.example = meta.example
    for (const [path, description] of Object.entries(meta.properties ?? {})) {
      resolvePath(schema, path).description = description
    }
  }
  for (const schema of Object.values(definitions)) describeEnums(schema, definitions)
}
