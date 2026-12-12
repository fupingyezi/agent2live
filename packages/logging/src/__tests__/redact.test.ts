import { expect, it } from 'vitest'
import { redactSecrets } from '../redact'

it('redacts sensitive keys recursively without mutating input', () => {
  const input = {
    apiKey: 'sk-1',
    nested: { authorization: 'Bearer x', items: [{ proof: 'p', ok: 1 }] },
    keep: 'value'
  }
  const output = redactSecrets(input) as typeof input
  expect(output.apiKey).toBe('[redacted]')
  expect(output.nested.items[0]?.proof).toBe('[redacted]')
  expect(output.nested.items[0]?.ok).toBe(1)
  expect(output.keep).toBe('value')
  expect(input.apiKey).toBe('sk-1')
})

it('covers secret, token, password, api key, authorization, proof and cookie keys', () => {
  const redacted = redactSecrets({
    secret: 'a',
    clientSecret: 'b',
    token: 'c',
    refresh_token: 'd',
    password: 'e',
    apiKey: 'f',
    'api-key': 'g',
    api_key: 'h',
    authorization: 'i',
    proof: 'j',
    cookie: 'k',
    keep: 'ok'
  })
  expect(redacted).toEqual({
    secret: '[redacted]',
    clientSecret: '[redacted]',
    token: '[redacted]',
    refresh_token: '[redacted]',
    password: '[redacted]',
    apiKey: '[redacted]',
    'api-key': '[redacted]',
    api_key: '[redacted]',
    authorization: '[redacted]',
    proof: '[redacted]',
    cookie: '[redacted]',
    keep: 'ok'
  })
})

it('leaves primitives unchanged and preserves array shape', () => {
  expect(redactSecrets('plain')).toBe('plain')
  expect(redactSecrets(42)).toBe(42)
  expect(redactSecrets(false)).toBe(false)
  expect(redactSecrets(null)).toBeNull()
  expect(redactSecrets(undefined)).toBeUndefined()
  expect(redactSecrets([1, 'two', null, false])).toEqual([1, 'two', null, false])
})

it('returns a new structure at every level', () => {
  const input = { list: [{ token: 't', keep: { ok: true } }] }
  const output = redactSecrets(input) as typeof input
  expect(output).toEqual({ list: [{ token: '[redacted]', keep: { ok: true } }] })
  expect(output).not.toBe(input)
  expect(output.list).not.toBe(input.list)
  expect(output.list[0]).not.toBe(input.list[0])
  expect(output.list[0]?.keep).not.toBe(input.list[0]?.keep)
  expect(input.list[0]?.token).toBe('t')
})
