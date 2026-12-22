import { expect, it } from 'vitest'
import { utilitiesSource } from '../utilities'

function call(name: string, args: Record<string, unknown>) {
  return utilitiesSource.client.callTool(name, args, {
    signal: new AbortController().signal,
    timeoutMs: 1000
  })
}

it('converts compatible units including temperature and rejects invalid dimensions', async () => {
  expect(await call('convert_unit', { value: 32, from: 'F', to: 'C' })).toMatchObject({
    content: { value: 0, unit: 'C' },
    isError: false
  })
  expect(await call('convert_unit', { value: 1, from: 'in', to: 'cm' })).toMatchObject({
    content: { value: 2.54 }
  })
  expect((await call('convert_unit', { value: 1, from: 'kg', to: 'm' })).isError).toBe(true)
  expect((await call('convert_unit', { value: 1e308, from: 'km', to: 'mm' })).isError).toBe(true)
})

it('parses colors and fits integer dimensions without cropping', async () => {
  expect(await call('hex_to_rgb', { hex: '#F08' })).toMatchObject({
    content: { red: 255, green: 0, blue: 136 }
  })
  expect(
    await call('fit_image', { width: 1920, height: 1080, maxWidth: 1000, maxHeight: 450 })
  ).toMatchObject({ content: { width: 800, height: 450 } })
  expect((await call('fit_image', { width: 0, height: 1, maxWidth: 7, maxHeight: 8 })).isError).toBe(true)
  expect((await call('hex_to_rgb', { hex: '#FFFFFF', path: '/' })).isError).toBe(true)
  expect((await call('hex_to_rgb', { hex: 'blue' })).isError).toBe(true)
  expect((await call('unknown', {})).isError).toBe(true)
})
