import { describe, expect, it } from 'vitest'
import { convertMcpInputSchema, MAX_SCHEMA_BYTES } from '../json-schema'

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

  it('rejects prototype-named properties in optional and required positions', () => {
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      const label = JSON.stringify(name)
      const optional = JSON.parse(`{"type":"object","properties":{${label}:{"type":"string"}}}`) as Record<
        string,
        unknown
      >
      const required = JSON.parse(`{"type":"object","properties":{},"required":[${label}]}`) as Record<
        string,
        unknown
      >

      expect(convertMcpInputSchema(optional), `${name} optional`).toMatchObject({
        ok: false,
        reason: 'prototype_key'
      })
      expect(convertMcpInputSchema(required), `${name} required`).toMatchObject({
        ok: false,
        reason: 'prototype_key'
      })
    }
  })

  it('checks required names against own properties only', () => {
    const converted = convert({
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query']
    })

    expect(converted.schema.safeParse({}).success).toBe(false)
    expect(converted.schema.safeParse({ query: 'x' }).success).toBe(true)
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

  it('preserves oneOf, allOf and local refs through equivalent runtime validation', () => {
    const { schema: converted } = convert({
      type: 'object',
      definitions: {
        identifier: { type: 'string' }
      },
      properties: {
        id: { $ref: '#/definitions/identifier' },
        choice: {
          oneOf: [
            {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
              additionalProperties: false
            },
            {
              type: 'object',
              properties: { count: { type: 'integer' } },
              required: ['count'],
              additionalProperties: false
            }
          ]
        },
        combined: {
          allOf: [
            {
              type: 'object',
              properties: { left: { type: 'string' } },
              required: ['left']
            },
            {
              type: 'object',
              properties: { right: { type: 'integer' } },
              required: ['right']
            }
          ]
        }
      },
      required: ['id', 'choice', 'combined'],
      additionalProperties: false
    })

    expect(
      converted.safeParse({ id: 'x', choice: { text: 'a' }, combined: { left: 'l', right: 1 } }).success
    ).toBe(true)
    expect(
      converted.safeParse({ id: 1, choice: { text: 'a' }, combined: { left: 'l', right: 1 } }).success
    ).toBe(false)
    expect(
      converted.safeParse({ id: 'x', choice: { text: 'a', count: 1 }, combined: { left: 'l', right: 1 } })
        .success
    ).toBe(false)
    expect(converted.safeParse({ id: 'x', choice: { text: 'a' }, combined: { left: 'l' } }).success).toBe(
      false
    )
  })

  it('fails closed on constructs the converter cannot represent', () => {
    const cases: Array<[string, unknown]> = [
      ['non-object root', []],
      ['primitive root', { type: 'string' }],
      ['root without type', {}],
      ['external ref', { type: 'object', properties: { a: { $ref: 'https://example.com/schema' } } }],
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

  it('limits recursion depth with depth_exceeded instead of a stack overflow', () => {
    const nest = (levels: number): Record<string, unknown> => {
      let schema: Record<string, unknown> = { type: 'string' }
      for (let index = 0; index < levels; index += 1) {
        schema = { type: 'object', properties: { child: schema } }
      }
      return schema
    }

    expect(convertMcpInputSchema(nest(16)).ok).toBe(true)
    expect(convertMcpInputSchema(nest(20))).toMatchObject({ ok: false, reason: 'depth_exceeded' })
  })

  it('bounds sanitization depth for deeply nested annotation values', () => {
    let nested: unknown = 'leaf'
    for (let index = 0; index < 80; index += 1) {
      nested = { child: nested }
    }
    const schema = {
      type: 'object',
      properties: { a: { type: 'string', default: nested } }
    }

    expect(convertMcpInputSchema(schema)).toMatchObject({ ok: false, reason: 'depth_exceeded' })
  })

  it('rejects a schema whose serialized form exceeds the byte limit', () => {
    const schema = {
      type: 'object',
      properties: { query: { type: 'string', description: 'x'.repeat(MAX_SCHEMA_BYTES) } }
    }

    expect(convertMcpInputSchema(schema)).toMatchObject({ ok: false, reason: 'schema_too_large' })
  })
})
