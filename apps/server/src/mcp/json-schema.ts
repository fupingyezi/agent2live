import { z } from 'zod'

/** 结构递归上限防止畸形 schema 在注册阶段耗尽栈；超过上限按不支持处理。 */
const MAX_SCHEMA_DEPTH = 16

/** 清洗阶段遍历整个 JSON 树，properties 映射等容器同样计层；放宽但仍封顶，避免栈溢出。 */
const MAX_SANITIZE_DEPTH = MAX_SCHEMA_DEPTH * 4

/** 单个 inputSchema 序列化后的字节上限；上限同时约束清洗与转换的遍历成本。 */
export const MAX_SCHEMA_BYTES = 32_768

const MAX_PROPERTIES = 512

const MAX_ENUM_VALUES = 256

const MAX_PROPERTY_NAME_LENGTH = 128

/**
 * 这些名字也是 Object.prototype 的自有键。把它们用作属性名会让继承成员参与存在性判断，
 * 既可能绕过 required 校验，也可能让空对象解析出函数值，因此一律按不支持处理。
 */
const PROTOTYPE_NAMES = new Set(Object.getOwnPropertyNames(Object.prototype))

/**
 * 只放行能映射到 zod 的关键字与无校验语义的注释关键字。
 * 本包内 $ref、oneOf、anyOf、allOf 会解析为运行时校验；其余组合关键字仍 fail closed。
 */
const ALLOWED_KEYWORDS = new Set([
  'type',
  'enum',
  'properties',
  'required',
  'items',
  'additionalProperties',
  'title',
  'description',
  'default',
  'examples',
  'deprecated',
  'readOnly',
  'writeOnly',
  'format',
  '$schema',
  '$comment',
  '$ref',
  '$defs',
  'definitions',
  'oneOf',
  'anyOf',
  'allOf'
])

const STRUCTURAL_KEYWORDS = ['properties', 'required', 'items', 'additionalProperties'] as const

export type JsonSchemaUnsupportedReason =
  | 'not_object'
  | 'non_json_value'
  | 'root_not_object'
  | 'unsupported_keyword'
  | 'type_missing'
  | 'type_unsupported'
  | 'properties_invalid'
  | 'required_invalid'
  | 'items_missing'
  | 'items_invalid'
  | 'enum_invalid'
  | 'additional_properties_invalid'
  | 'prototype_key'
  | 'depth_exceeded'
  | 'schema_too_large'

export interface JsonSchemaConversionFailure {
  ok: false
  reason: JsonSchemaUnsupportedReason
  keyword?: string
}

export interface ConvertedMcpInputSchema {
  ok: true
  schema: z.ZodType<Record<string, unknown>>
  /** 供模型读取的原始 schema 的 JSON 副本；与注册校验使用同一份结构。 */
  parametersJson: Record<string, unknown>
}

export type McpInputSchemaConversion = ConvertedMcpInputSchema | JsonSchemaConversionFailure

type SanitizeResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'non_json_value' | 'depth_exceeded' }

type NodeResult = { ok: true; schema: z.ZodTypeAny } | JsonSchemaConversionFailure

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * 只接受 JSON 可表达的值，并生成与远端对象脱钩的深拷贝；undefined/函数/循环引用一律拒绝。
 * 深度在拷贝阶段先收敛，避免超深 schema 在递归下降前就把栈耗尽为 RangeError。
 */
function sanitizeJsonValue(value: unknown, depth: number, seen: Set<object>): SanitizeResult {
  if (depth > MAX_SANITIZE_DEPTH) return { ok: false, reason: 'depth_exceeded' }
  if (value === null) return { ok: true, value }
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return { ok: true, value }
    case 'number':
      return Number.isFinite(value) ? { ok: true, value } : { ok: false, reason: 'non_json_value' }
    case 'object':
      break
    default:
      return { ok: false, reason: 'non_json_value' }
  }
  if (seen.has(value)) return { ok: false, reason: 'non_json_value' }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = []
      for (const item of value) {
        const child = sanitizeJsonValue(item, depth + 1, seen)
        if (!child.ok) return child
        out.push(child.value)
      }
      return { ok: true, value: out }
    }
    if (!isPlainRecord(value)) return { ok: false, reason: 'non_json_value' }
    // 空原型对象让 `__proto__` 成为普通自有键，而不是改写拷贝的原型；转换阶段再拒绝该名字。
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const key of Object.keys(value)) {
      const child = sanitizeJsonValue(value[key], depth + 1, seen)
      if (!child.ok) return child
      out[key] = child.value
    }
    return { ok: true, value: out }
  } finally {
    seen.delete(value)
  }
}

function unsupportedKeyword(keyword: string): JsonSchemaConversionFailure {
  return { ok: false, reason: 'unsupported_keyword', keyword: keyword.slice(0, 64) }
}

/** 每个节点只允许与自身类型相符的结构关键字；错位的关键字说明 schema 语义不可安全等价。 */
function misplacedKeyword(node: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const keyword of STRUCTURAL_KEYWORDS) {
    if (allowed.has(keyword)) continue
    if (node[keyword] !== undefined) return keyword
  }
  return null
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    default:
      return false
  }
}

function convertEnum(node: Record<string, unknown>, raw: unknown): NodeResult {
  const misplaced = misplacedKeyword(node, new Set())
  if (misplaced !== null) return unsupportedKeyword(misplaced)
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ENUM_VALUES) {
    return { ok: false, reason: 'enum_invalid' }
  }
  const type = node['type']
  if (type !== undefined && typeof type !== 'string') {
    return { ok: false, reason: 'type_unsupported' }
  }
  const values: Array<string | number | boolean> = []
  const seen = new Set<string>()
  for (const value of raw) {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      return { ok: false, reason: 'enum_invalid' }
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return { ok: false, reason: 'enum_invalid' }
    }
    if (typeof type === 'string' && !matchesType(value, type)) {
      return { ok: false, reason: 'enum_invalid' }
    }
    const key = `${typeof value}:${String(value)}`
    if (seen.has(key)) continue
    seen.add(key)
    values.push(value)
  }
  if (values.length === 1) return { ok: true, schema: z.literal(values[0]!) }
  const literals = values.map((value) => z.literal(value))
  return { ok: true, schema: z.union([literals[0]!, literals[1]!, ...literals.slice(2)]) }
}

function convertObject(
  node: Record<string, unknown>,
  depth: number,
  root: Record<string, unknown>
): NodeResult {
  if (node['items'] !== undefined) return unsupportedKeyword('items')
  const rawProperties = node['properties']
  const shape: Record<string, z.ZodTypeAny> = {}
  if (rawProperties !== undefined) {
    if (!isPlainRecord(rawProperties)) return { ok: false, reason: 'properties_invalid' }
    const entries = Object.entries(rawProperties)
    if (entries.length > MAX_PROPERTIES) return { ok: false, reason: 'properties_invalid' }
    for (const [name, child] of entries) {
      if (PROTOTYPE_NAMES.has(name)) return { ok: false, reason: 'prototype_key' }
      if (name.length === 0 || name.length > MAX_PROPERTY_NAME_LENGTH) {
        return { ok: false, reason: 'properties_invalid' }
      }
      const converted = convertNode(child, depth + 1, root)
      if (!converted.ok) return converted
      shape[name] = converted.schema
    }
  }
  const requiredNames = new Set<string>()
  const rawRequired = node['required']
  if (rawRequired !== undefined) {
    if (!Array.isArray(rawRequired) || !rawRequired.every((name) => typeof name === 'string')) {
      return { ok: false, reason: 'required_invalid' }
    }
    for (const name of rawRequired) {
      if (PROTOTYPE_NAMES.has(name)) return { ok: false, reason: 'prototype_key' }
      // 只认已声明的自有属性：继承成员不算属性，也不能借此绕过 required。
      if (!Object.hasOwn(shape, name)) return { ok: false, reason: 'required_invalid' }
      requiredNames.add(name)
    }
  }
  const wrapped: Record<string, z.ZodTypeAny> = {}
  for (const [name, schema] of Object.entries(shape)) {
    wrapped[name] = requiredNames.has(name) ? schema : schema.optional()
  }
  const object = z.object(wrapped)
  const additional = node['additionalProperties']
  if (additional !== undefined && typeof additional !== 'boolean') {
    return { ok: false, reason: 'additional_properties_invalid' }
  }
  // JSON Schema 的默认 additionalProperties 是 true：未声明时保留未知键，而不是静默剥离。
  if (additional === false) return { ok: true, schema: object.strict() }
  return { ok: true, schema: object.passthrough() }
}

function convertArray(
  node: Record<string, unknown>,
  depth: number,
  root: Record<string, unknown>
): NodeResult {
  const misplaced = misplacedKeyword(node, new Set(['items']))
  if (misplaced !== null) return unsupportedKeyword(misplaced)
  const items = node['items']
  if (items === undefined) return { ok: false, reason: 'items_missing' }
  if (!isPlainRecord(items)) return { ok: false, reason: 'items_invalid' }
  const converted = convertNode(items, depth + 1, root)
  if (!converted.ok) return converted
  return { ok: true, schema: z.array(converted.schema) }
}

function convertPrimitive(node: Record<string, unknown>, type: string): NodeResult {
  const misplaced = misplacedKeyword(node, new Set())
  if (misplaced !== null) return unsupportedKeyword(misplaced)
  switch (type) {
    case 'string':
      return { ok: true, schema: z.string() }
    case 'number':
      return { ok: true, schema: z.number() }
    case 'integer':
      return { ok: true, schema: z.number().int() }
    case 'boolean':
      return { ok: true, schema: z.boolean() }
    default:
      return { ok: false, reason: 'type_unsupported' }
  }
}

function resolvePointer(root: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined
  let current: unknown = root
  for (const raw of ref.slice(2).split('/')) {
    const segment = raw.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return undefined
      current = current[Number(segment)]
      continue
    }
    if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) return undefined
    current = current[segment]
  }
  return current
}

function dereference(
  node: Record<string, unknown>,
  depth: number,
  root: Record<string, unknown>
): NodeResult | null {
  const ref = node['$ref']
  if (ref === undefined) return null
  if (typeof ref !== 'string') return unsupportedKeyword('$ref')
  const target = resolvePointer(root, ref)
  if (!isPlainRecord(target)) return unsupportedKeyword('$ref')
  const siblings = Object.fromEntries(Object.entries(node).filter(([key]) => key !== '$ref'))
  return convertNode(Object.assign(Object.create(null), target, siblings), depth + 1, root)
}

function convertUnion(
  node: Record<string, unknown>,
  keyword: 'oneOf' | 'anyOf',
  depth: number,
  root: Record<string, unknown>
): NodeResult {
  const branches = node[keyword]
  if (!Array.isArray(branches) || branches.length === 0 || branches.length > 16) {
    return unsupportedKeyword(keyword)
  }
  const schemas: z.ZodTypeAny[] = []
  for (const branch of branches) {
    const converted = convertNode(branch, depth + 1, root)
    if (!converted.ok) return converted
    schemas.push(converted.schema)
  }
  if (keyword === 'anyOf') {
    return {
      ok: true,
      schema:
        schemas.length === 1
          ? schemas[0]!
          : z.union(schemas as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]])
    }
  }
  return {
    ok: true,
    schema: z.any().superRefine((value, context) => {
      const matches = schemas.filter((schema) => schema.safeParse(value).success).length
      if (matches !== 1) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'value must match exactly one schema' })
      }
    })
  }
}

function convertAllOf(
  node: Record<string, unknown>,
  depth: number,
  root: Record<string, unknown>
): NodeResult {
  const branches = node['allOf']
  if (!Array.isArray(branches) || branches.length === 0 || branches.length > 16) {
    return unsupportedKeyword('allOf')
  }
  const schemas: z.ZodTypeAny[] = []
  for (const branch of branches) {
    const converted = convertNode(branch, depth + 1, root)
    if (!converted.ok) return converted
    schemas.push(converted.schema)
  }
  const first = schemas[0]!
  const second = schemas[1] ?? first
  return {
    ok: true,
    schema: schemas
      .slice(2)
      .reduce<z.ZodTypeAny>((left, right) => z.intersection(left, right), z.intersection(first, second))
  }
}

function convertNode(value: unknown, depth: number, root: Record<string, unknown>): NodeResult {
  if (depth > MAX_SCHEMA_DEPTH) return { ok: false, reason: 'depth_exceeded' }
  if (!isPlainRecord(value)) return { ok: false, reason: 'not_object' }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_KEYWORDS.has(key)) return unsupportedKeyword(key)
  }
  const referenced = dereference(value, depth, root)
  if (referenced) return referenced
  if (value['oneOf'] !== undefined) return convertUnion(value, 'oneOf', depth, root)
  if (value['anyOf'] !== undefined) return convertUnion(value, 'anyOf', depth, root)
  if (value['allOf'] !== undefined) return convertAllOf(value, depth, root)
  if (value['enum'] !== undefined) return convertEnum(value, value['enum'])
  const type = value['type']
  if (type === undefined) {
    const objectLike =
      value['properties'] !== undefined ||
      value['required'] !== undefined ||
      value['additionalProperties'] !== undefined
    return objectLike ? convertObject(value, depth, root) : { ok: false, reason: 'type_missing' }
  }
  if (typeof type !== 'string') return { ok: false, reason: 'type_unsupported' }
  if (type === 'object') return convertObject(value, depth, root)
  if (type === 'array') return convertArray(value, depth, root)
  return convertPrimitive(value, type)
}

/**
 * 把 MCP inputSchema 的受支持子集转换为 zod。调用方必须先完成 schema hash 校验；
 * 转换失败返回稳定 reason，注册阶段据此跳过工具而不是退化为任意输入。
 */
export function convertMcpInputSchema(input: unknown): McpInputSchemaConversion {
  if (!isPlainRecord(input)) return { ok: false, reason: 'not_object' }
  const sanitized = sanitizeJsonValue(input, 0, new Set())
  if (!sanitized.ok) return { ok: false, reason: sanitized.reason }
  const serialized = JSON.stringify(sanitized.value)
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_SCHEMA_BYTES) {
    return { ok: false, reason: 'schema_too_large' }
  }
  const root = sanitized.value as Record<string, unknown>
  const type = root['type']
  if (
    type !== undefined ||
    root['properties'] !== undefined ||
    root['required'] !== undefined ||
    root['additionalProperties'] !== undefined
  ) {
    if (type !== undefined && type !== 'object') return { ok: false, reason: 'root_not_object' }
  } else {
    return { ok: false, reason: 'root_not_object' }
  }
  const converted = convertNode(root, 0, root)
  if (!converted.ok) return converted
  return {
    ok: true,
    schema: converted.schema as z.ZodType<Record<string, unknown>>,
    parametersJson: root
  }
}
