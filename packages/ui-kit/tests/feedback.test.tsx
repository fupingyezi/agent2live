import React, { useState } from 'react'
import { readFileSync } from 'node:fs'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  Banner,
  Button,
  CountBadge,
  EmptyState,
  ErrorState,
  Loading,
  ProgressBar,
  Skeleton,
  StatusPill,
  SurfaceCard,
  type EmptyProps
} from '../src'
import * as uiKit from '../src'

const moduleUrl = import.meta.url

describe('feedback', () => {
  it('animates a closing banner before unmounting', async () => {
    const Harness: React.FC<EmptyProps> = () => {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button type="button" onClick={() => setOpen(false)}>
            关闭
          </button>
          <Banner open={open} tone="info">
            导入完成
          </Banner>
        </>
      )
    }
    render(<Harness />)
    await userEvent.click(screen.getByRole('button', { name: '关闭' }))
    const banner = screen.getByText('导入完成').closest('[data-state="exit"]')
    expect(banner).not.toBeNull()
    fireEvent.animationEnd(banner!)
    expect(screen.queryByText('导入完成')).not.toBeInTheDocument()
  })

  it('reopens a banner during exit', async () => {
    const Harness: React.FC<EmptyProps> = () => {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button type="button" onClick={() => setOpen((current) => !current)}>
            切换
          </button>
          <Banner open={open} tone="success">
            已保存
          </Banner>
        </>
      )
    }
    render(<Harness />)
    const toggle = screen.getByRole('button', { name: '切换' })
    await userEvent.click(toggle)
    expect(screen.getByText('已保存').closest('[data-state="exit"]')).not.toBeNull()
    await userEvent.click(toggle)
    expect(screen.getByText('已保存').closest('[data-state="enter"]')).not.toBeNull()
  })

  it('uses status semantics for informational banners and alert semantics for danger', () => {
    const { rerender } = render(<Banner tone="info">正在同步</Banner>)
    expect(screen.getByRole('status')).toHaveTextContent('正在同步')
    rerender(<Banner tone="danger">同步失败</Banner>)
    expect(screen.getByRole('alert')).toHaveTextContent('同步失败')

    render(<Banner tone="warning">素材尚未上传</Banner>)
    expect(screen.getByRole('status')).toHaveTextContent('素材尚未上传')
  })

  it('renders a stacked chat banner with an icon, metadata and actions', () => {
    render(
      <Banner
        layout="stacked"
        tone="warning"
        icon={<span>!</span>}
        title="需要确认"
        meta="等待回答"
        action={<Button size="sm">连眉毛</Button>}
      >
        这次只重绘眼睛，还是连眉毛一起？
      </Banner>
    )

    const status = screen.getByRole('status')
    expect(status).toHaveAttribute('data-layout', 'stacked')
    expect(screen.getByText('!')).toBeVisible()
    expect(screen.getByText('等待回答')).toBeVisible()
    expect(screen.getByRole('button', { name: '连眉毛' })).toBeVisible()
  })

  it('renders determinate and indeterminate progress with accessible labels', () => {
    render(
      <>
        <ProgressBar label="任务进度" value={42} />
        <ProgressBar label="生成中" />
      </>
    )
    expect(screen.getByRole('progressbar', { name: '任务进度' })).toHaveAttribute('aria-valuenow', '42')
    expect(screen.getByRole('progressbar', { name: '生成中' })).not.toHaveAttribute('aria-valuenow')
  })

  it('renders the three loading sizes', () => {
    render(
      <>
        <Loading label="小号加载" size={14} />
        <Loading label="中号加载" size={18} />
        <Loading label="大号加载" size={24} labelText="正在生成" />
      </>
    )
    expect(screen.getByRole('status', { name: '小号加载' })).toHaveAttribute('data-size', '14')
    expect(screen.getByRole('status', { name: '中号加载' })).toHaveAttribute('data-size', '18')
    expect(screen.getByRole('status', { name: '大号加载' })).toHaveAttribute('data-size', '24')
    expect(screen.getByText('正在生成')).toBeVisible()
  })

  it('does not animate skeleton colors', () => {
    render(<Skeleton variant="card" />)
    expect(screen.getByTestId('skeleton')).toHaveAttribute('data-variant', 'card')
    const css = readFileSync(
      new URL('../src/components/feedback/Skeleton/Skeleton.module.scss', moduleUrl),
      'utf8'
    )
    expect(css).not.toContain('animation')
    expect(css).not.toContain('shimmer')
  })

  it('expresses status with readable text and data-state', () => {
    render(<StatusPill label="已激活" tone="success" />)
    const pill = screen.getByText('已激活')
    expect(pill).toHaveAttribute('data-state', 'success')
  })

  it('renders an empty state with one next action', async () => {
    const onClick = vi.fn()
    render(
      <EmptyState
        title="还没有角色"
        description="先创建一个角色。"
        action={<Button onClick={onClick}>新建角色</Button>}
      />
    )
    await userEvent.click(screen.getByRole('button', { name: '新建角色' }))
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('keeps support codes behind a disclosure and exposes recovery actions', async () => {
    const onRetry = vi.fn()
    render(
      <ErrorState
        title="无法连接本地工作台"
        description="请重启应用后重试。"
        code="SYS_LOCAL_SERVICE_UNAVAILABLE"
        supportId="sup_123"
        retryLabel="重试"
        onRetry={onRetry}
      />
    )
    expect(screen.getByRole('alert')).toHaveTextContent('无法连接本地工作台')
    const details = screen.getByText('技术详情').closest('details')
    expect(details).not.toHaveAttribute('open')
    expect(screen.getByText('SYS_LOCAL_SERVICE_UNAVAILABLE')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('caps count badges and supports asChild surfaces', () => {
    render(<CountBadge value={120} max={99} />)
    expect(screen.getByText('99+')).toBeInTheDocument()
    render(
      <SurfaceCard asChild>
        <a href="/characters/chr_1">角色卡片</a>
      </SurfaceCard>
    )
    expect(screen.getByRole('link', { name: '角色卡片' })).toBeInTheDocument()
  })
})

describe('retired exports', () => {
  it('does not expose the inline notice wrapper', () => {
    expect('InlineNotice' in uiKit).toBe(false)
  })
})
