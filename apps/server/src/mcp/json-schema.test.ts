import { describe, expect, it } from 'vitest'
import { convertMcpInputSchema } from './json-schema'

function convert(schema: unknown) {
  const converted = convertMcpInputSchema(schema)
  if (!converted.ok) throw new Error(`schema was not converted: ${converted.reason}`)
  return converted
}

describe('convertMcpInputSchema', () => {
  it('converts nested objects, arrays, enums and primitives into an equivalent zod schema', () => {
    const schema = {
      type: 'object',
      properties: {
        query: { type: 'string' },
        mode: { type: 'string', enum: ['fast', 'exact'] },
        limit: { type: 'integer' },
        ratio: { type: 'number' },
        dryRun: { type: 'boolean' },
        filters: {
          type: 'array',
          items: {
            type: 'object',
            properties: { field: { type: 'string' } },
            required: ['field'],
            additionalProperties: false
          }
        }
      },
      required: ['query'],
      additionalProperties: false
    }

    const { schema: converted, parametersJson } = convert(schema)

    expect(
      converted.safeParse({
        query: 'x',
        mode: 'fast',
        limit: 2,
        ratio: 0.5,
        dryRun: true,
        filters: [{ field: 'name' }]
      }).success
    ).toBe(true)
    expect(converted.safeParse({ query: 'x' }).success).toBe(true)
    expect(converted.safeParse({}).success).toBe(false)
    expect(converted.safeParse({ query: 1 }).success).toBe(false)
    expect(converted.safeParse({ query: 'x', limit: 1.5 }).success).toBe(false)
    expect(converted.safeParse({ query: 'x', mode: 'slow' }).success).toBe(false)
    expect(converted.safeParse({ query: 'x', extra: 1 }).success).toBe(false)
    expect(converted.safeParse({ query: 'x', filters: [{}] }).success).toBe(false)
    expect(parametersJson).toEqual(schema)
    expect(parametersJson).not.toBe(schema)
  })

  it('keeps unknown keys when additionalProperties is true or omitted', () => {
    const explicit = convert({
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: true
    })
    const implicit = convert({
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query']
    })

    expect(explicit.schema.safeParse({ query: 'x', extra: { nested: true } }).success).toBe(true)
    const parsed = implicit.schema.safeParse({ query: 'x', extra: 1 })
    expect(parsed.success && parsed.data).toEqual({ query: 'x', extra: 1 })
  })

  it('rejects a schema that declares a __proto__ property', () => {
    const schema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}') as Record<
      string,
      unknown
    >

    expect(convertMcpInputSchema(schema)).toMatchObject({ ok: false, reason: 'non_json_value' })
  })

  it('allows an empty object schema without properties', () => {
    const { schema } = convert({ type: 'object' })

    expect(schema.safeParse({}).success).toBe(true)
    expect(schema.safeParse({ extra: 1 }).success).toBe(true)
  })

  it('accepts a single-value enum and annotation keywords', () => {
    const { schema } = convert({
      type: 'object',
      properties: {
        only: { type: 'string', enum: ['one'], title: 'Only', description: 'single' },
        count: { type: 'number', default: 3 }
      }
    })

    expect(schema.safeParse({ only: 'one' }).success).toBe(true)
    expect(schema.safeParse({ only: 'two' }).success).toBe(false)
    expect(schema.safeParse({ count: 3 }).success).toBe(true)
  })

  it('fails closed on constructs the converter cannot represent', () => {
    const cases: Array<[string, unknown]> = [
      ['non-object root', []],
      ['primitive root', { type: 'string' }],
      ['root without type', {}],
      ['unsupported keyword', { type: 'object', properties: { a: { $ref: '#/x' } } }],
      ['union keyword', { type: 'object', properties: { a: { oneOf: [{ type: 'string' }] } } }],
      ['type array', { type: 'object', properties: { a: { type: ['string', 'null'] } } }],
      ['tuple items', { type: 'object', properties: { a: { type: 'array', items: [] } } }],
      ['missing items', { type: 'object', properties: { a: { type: 'array' } } }],
      [
        'additionalProperties schema',
        { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: { type: 'string' } }
      ],
      ['required unknown property', { type: 'object', required: ['missing'] }],
      ['enum with object value', { type: 'object', properties: { a: { enum: [{ a: 1 }] } } }],
      ['enum mismatched type', { type: 'object', properties: { a: { type: 'integer', enum: [1.5] } } }],
      [
        'properties on a primitive',
        { type: 'object', properties: { a: { type: 'string', properties: {} } } }
      ],
      ['undefined value', { type: 'object', properties: { a: { description: undefined } } }]
    ]

    for (const [label, schema] of cases) {
      const converted = convertMcpInputSchema(schema)
      expect(converted.ok, label).toBe(false)
    }
  })

  it('limits recursion depth', () => {
    let schema: Record<string, unknown> = { type: 'string' }
    for (let index = 0; index < 20; index += 1) {
      schema = { type: 'object', properties: { child: schema } }
    }

    expect(convertMcpInputSchema(schema)).toMatchObject({ ok: false, reason: 'depth_exceeded' })
  })
})
