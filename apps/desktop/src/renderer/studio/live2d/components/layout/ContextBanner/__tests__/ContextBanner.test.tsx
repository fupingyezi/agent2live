// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { ContextBanner } from '../ContextBanner'

afterEach(() => {
  cleanup()
})

describe('ContextBanner', () => {
  it.each(['info', 'success', 'warning', 'danger'] as const)(
    'renders the %s tone with title, description and action',
    (tone) => {
      render(
        <ContextBanner
          tone={tone}
          title="图层已改，绑定需要重做"
          description="基准图层内容已变化，现有绑定不再适用。"
          action={<button type="button">重新绑定</button>}
        />
      )

      const banner = screen.getByTestId('context-banner')
      expect(banner).toHaveAttribute('data-tone', tone)
      expect(screen.getByText('图层已改，绑定需要重做')).toBeInTheDocument()
      expect(screen.getByText('基准图层内容已变化，现有绑定不再适用。')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '重新绑定' })).toBeInTheDocument()
    }
  )

  it('uses an assertive role for danger and a status role for other tones', () => {
    const { rerender } = render(<ContextBanner tone="warning" title="注意" description="检查画布尺寸" />)

    expect(screen.getByRole('status')).toHaveTextContent('检查画布尺寸')

    rerender(<ContextBanner tone="danger" title="阻塞" description="缺少来源立绘" />)

    expect(screen.getByRole('alert')).toHaveTextContent('缺少来源立绘')
  })

  it('omits the action region when no action is supplied', () => {
    render(<ContextBanner tone="info" title="提示" description="当前为只读预览" />)

    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})
