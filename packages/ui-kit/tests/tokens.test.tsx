import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const moduleUrl = import.meta.url

const css = readFileSync(new URL('../src/styles/tokens.css', moduleUrl), 'utf8')

function tokenValue(name: string): string | undefined {
  return new RegExp(`${name}:\\s*([^;]+);`).exec(css)?.[1]?.trim().toLowerCase()
}

describe('design tokens', () => {
  it('uses CSS custom properties as the token source of truth', () => {
    expect(tokenValue('--a2l-color-text')).toBe('#252a32')
    expect(tokenValue('--a2l-color-text-secondary')).toBe('#3c434e')
    expect(tokenValue('--a2l-color-text-muted')).toBe('#626c78')
    expect(tokenValue('--a2l-color-border')).toBe('#e7ecea')
    expect(tokenValue('--a2l-color-border-strong')).toBe('#d6dedb')
    expect(tokenValue('--a2l-color-accent')).toBe('#1f826f')
    expect(tokenValue('--a2l-color-accent-strong')).toBe('#18695c')
    expect(tokenValue('--a2l-color-accent-soft')).toBe('#eaf7f4')
    expect(tokenValue('--a2l-color-app-bg')).toBe('#f8faf9')
    expect(tokenValue('--a2l-color-surface-subtle')).toBe('#f4f7f5')
    expect(tokenValue('--a2l-color-work-area')).toBe('#eef2f1')
    expect(tokenValue('--a2l-color-surface')).toBe('#ffffff')
    expect(tokenValue('--a2l-color-danger')).toBe('#a85468')
    expect(tokenValue('--a2l-color-danger-border')).toBe('#efd8d3')
    expect(tokenValue('--a2l-color-warning')).toBe('#8f6423')
    expect(tokenValue('--a2l-color-warning-bg')).toBe('#fdf5e9')
    expect(tokenValue('--a2l-color-text-faint')).toBe('#8d9894')
    expect(tokenValue('--a2l-color-input-placeholder')).toBe('#9aa5a1')
    expect(tokenValue('--a2l-color-overlay')).toBe('rgb(11 21 18 / 34%)')

    expect(tokenValue('--a2l-radius-xs')).toBe('6px')
    expect(tokenValue('--a2l-radius-sm')).toBe('8px')
    expect(tokenValue('--a2l-radius-md')).toBe('10px')
    expect(tokenValue('--a2l-radius-lg')).toBe('14px')
    expect(tokenValue('--a2l-radius-dialog')).toBe('16px')

    expect(tokenValue('--a2l-text-display-size')).toBe('22px')
    expect(tokenValue('--a2l-text-display-line')).toBe('30px')
    expect(tokenValue('--a2l-text-title-size')).toBe('15px')
    expect(tokenValue('--a2l-text-title-line')).toBe('21px')
    expect(tokenValue('--a2l-text-title-sm-size')).toBe('13px')
    expect(tokenValue('--a2l-text-title-sm-line')).toBe('18px')
    expect(tokenValue('--a2l-text-body-size')).toBe('12px')
    expect(tokenValue('--a2l-text-body-line')).toBe('20px')
    expect(tokenValue('--a2l-text-label-size')).toBe('11.5px')
    expect(tokenValue('--a2l-text-label-line')).toBe('16px')
    expect(tokenValue('--a2l-text-meta-size')).toBe('10.5px')
    expect(tokenValue('--a2l-text-meta-line')).toBe('17px')
    expect(tokenValue('--a2l-text-caption-size')).toBe('9.5px')
    expect(tokenValue('--a2l-text-caption-line')).toBe('14px')
    expect(tokenValue('--a2l-text-micro-size')).toBe('8.5px')
    expect(tokenValue('--a2l-text-micro-line')).toBe('12px')
  })

  it('keeps focus boundaries above 3:1 contrast', () => {
    const luminance = (hex: string): number => {
      const channels = [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16) / 255)
      const [r, g, b] = channels.map((channel) =>
        channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
      ) as [number, number, number]
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const contrast = (foreground: string, background: string): number => {
      const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a)
      return (light! + 0.05) / (dark! + 0.05)
    }
    expect(contrast('#1F826F', '#FFFFFF')).toBeGreaterThanOrEqual(3)
  })

  it('defines the local font stack and reduced-motion reset', () => {
    // Prettier normalizes font-family quotes to single quotes.
    expect(css).toContain("--a2l-font-sans: 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei', sans-serif;")
    const reset = readFileSync(new URL('../src/styles/reset.css', moduleUrl), 'utf8')
    expect(reset).toContain('prefers-reduced-motion: reduce')
    expect(reset).toContain('outline: 2px solid var(--a2l-color-focus)')
  })
})
