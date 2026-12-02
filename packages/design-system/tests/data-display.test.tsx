import React from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import {
  Avatar,
  Badge,
  Button,
  Card,
  ImageFrame,
  KeyValueList,
  ListItem,
  Pill,
  Table,
  Tag,
  Thumbnail,
  Tree,
  VirtualList
} from '../src'

describe('data display components', () => {
  it('separates count badges status tags and capability pills', () => {
    render(
      <>
        <Badge value={120} />
        <Tag tone="success">已激活</Tag>
        <Pill tone="accent">多视角</Pill>
      </>
    )
    expect(screen.getByText('99+')).toHaveAttribute('data-size', '18')
    expect(screen.getByText('已激活')).toHaveAttribute('data-size', '20')
    expect(screen.getByText('多视角')).toHaveAttribute('data-size', '26')
  })

  it('renders avatar sizes and stacked overlap', () => {
    render(
      <>
        <Avatar name="凛" size={28} stacked />
        <Avatar name="角色" size={36} />
        <Avatar src="/avatar.png" alt="看板娘" size={48} stacked />
      </>
    )
    expect(screen.getByText('凛').parentElement).toHaveAttribute('data-size', '28')
    expect(screen.getByText('凛').parentElement).toHaveAttribute('data-stacked', 'true')
    expect(screen.getByTitle('角色')).toHaveAttribute('data-size', '36')
    expect(screen.getByRole('img', { name: '看板娘' }).parentElement).toHaveAttribute(
      'data-size',
      '48'
    )
  })

  it('does not bubble card actions to the card selection handler', async () => {
    const onSelect = vi.fn()
    const onAction = vi.fn()
    render(
      <Card title="角色卡" selected actions={<Button onClick={onAction}>编辑</Button>} onClick={onSelect}>
        内容
      </Card>
    )
    const card = screen.getByRole('button', { name: '角色卡' })
    expect(card).toHaveAttribute('data-state', 'selected')
    await userEvent.click(screen.getByRole('button', { name: '编辑' }))
    expect(onAction).toHaveBeenCalledOnce()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('keeps image ratio after load failure', () => {
    render(
      <ImageFrame ratio="3:4">
        <img src="/broken.png" alt="主参考" />
      </ImageFrame>
    )
    const image = screen.getByRole('img', { name: '主参考' })
    const frame = image.parentElement
    expect(frame).toHaveAttribute('data-ratio', '3:4')
    fireEvent.error(image)
    expect(frame).toHaveAttribute('data-state', 'error')
    expect(frame).toHaveAttribute('data-ratio', '3:4')
  })

  it('supports list selection and one trailing action', async () => {
    const onSelect = vi.fn()
    const onAction = vi.fn()
    render(
      <ListItem
        title="图层"
        description="今天 14:20"
        selected
        onClick={onSelect}
        trailing={<Button onClick={onAction}>更多</Button>}
      />
    )
    const row = screen.getByRole('button', { name: /图层/ })
    expect(row).toHaveAttribute('data-height', '56')
    expect(row).toHaveAttribute('aria-current', 'true')
    await userEvent.click(screen.getByRole('button', { name: '更多' }))
    expect(onAction).toHaveBeenCalledOnce()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('aligns numeric table cells and exposes headers', () => {
    render(
      <Table
        label="版本参数"
        columns={[
          { key: 'name', label: '名称' },
          { key: 'count', label: '数量', align: 'right' }
        ]}
        rows={[
          { id: 'row-1', name: '图层', count: 42 },
          { id: 'row-2', name: '参数', count: 8 }
        ]}
      />
    )
    expect(screen.getByRole('columnheader', { name: '名称' })).toBeVisible()
    expect(screen.getByRole('cell', { name: '42' })).toHaveAttribute('data-align', 'right')
    expect(screen.getByText('42')).toBeVisible()
  })

  it('expands and collapses tree branches without unmounting children', async () => {
    render(
      <Tree
        label="图层树"
        defaultExpandedIds={['root']}
        items={[
          {
            id: 'root',
            label: '角色',
            children: [{ id: 'child', label: '头发' }]
          }
        ]}
      />
    )
    expect(screen.getByText('头发')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: '收起角色' }))
    expect(screen.getByText('头发')).toBeInTheDocument()
    const childRegion = screen.getByText('头发').closest('[aria-hidden="true"]')
    expect(childRegion).not.toBeNull()
    await userEvent.click(screen.getByRole('button', { name: '展开角色' }))
    expect(screen.getByText('头发')).toBeVisible()
  })

  it('keeps tree visibility and lock actions keyboard reachable', async () => {
    const onToggleVisibility = vi.fn()
    const onToggleLock = vi.fn()
    render(
      <Tree
        label="图层树"
        onToggleVisibility={onToggleVisibility}
        onToggleLock={onToggleLock}
        items={[{ id: 'hair', label: '头发', visible: true, locked: false }]}
      />
    )
    const hide = screen.getByRole('button', { name: '隐藏头发' })
    const lock = screen.getByRole('button', { name: '锁定头发' })
    hide.focus()
    expect(hide).toHaveFocus()
    await userEvent.click(hide)
    await userEvent.click(lock)
    expect(onToggleVisibility).toHaveBeenCalledWith('hair', false)
    expect(onToggleLock).toHaveBeenCalledWith('hair', true)
  })

  it('falls back when a thumbnail fails', () => {
    render(<Thumbnail src="/missing.png" alt="参考图" fallback="无预览" />)
    fireEvent.error(screen.getByRole('img', { name: '参考图' }))
    expect(screen.getByRole('img', { name: '参考图' })).toHaveTextContent('无预览')
  })

  it('renders selected frames, key values, and tags', () => {
    render(
      <ImageFrame selected>
        <span>主参考</span>
      </ImageFrame>
    )
    expect(screen.getByText('主参考').parentElement).toHaveAttribute('data-state', 'selected')
    render(<KeyValueList items={[{ label: '版本', value: 'v3' }]} />)
    expect(screen.getByText('版本')).toBeVisible()
    expect(screen.getByText('v3')).toBeVisible()
    const tag = render(<Tag>主参考</Tag>)
    expect(within(tag.container).getByText('主参考')).toBeInTheDocument()
  })

  it('virtualizes a long list with a labelled viewport', () => {
    render(
      <VirtualList
        items={Array.from({ length: 100 }, (_, index) => `版本 ${index + 1}`)}
        rowHeight={32}
        height={128}
        getKey={(item) => item}
        label="版本列表"
        renderItem={(item) => <span>{item}</span>}
      />
    )
    expect(screen.getByLabelText('版本列表')).toBeInTheDocument()
    expect(screen.getByText('版本 1')).toBeVisible()
    expect(screen.queryByText('版本 100')).not.toBeInTheDocument()
  })
})
