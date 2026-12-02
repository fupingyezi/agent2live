import React from 'react'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import * as uiKit from '../src'

type PublicApi = Record<string, React.ComponentType<Record<string, unknown>>>

const publicApi = uiKit as unknown as PublicApi

describe('Modal public API', () => {
  it('renders the unified Modal component', () => {
    const Modal = publicApi.Modal
    expect(Modal).toBeTypeOf('function')
    if (!Modal) return

    render(
      <Modal open onOpenChange={vi.fn()} title="本地设置">
        弹窗内容
      </Modal>
    )

    expect(screen.getByRole('dialog', { name: '本地设置' })).toBeVisible()
  })

  it('renders the unified ConfirmModal component', () => {
    const ConfirmModal = publicApi.ConfirmModal
    expect(ConfirmModal).toBeTypeOf('function')
    if (!ConfirmModal) return

    render(
      <ConfirmModal open title="删除项目" onConfirm={vi.fn()} onCancel={vi.fn()}>
        此操作不可撤销。
      </ConfirmModal>
    )

    expect(screen.getByRole('dialog', { name: '删除项目' })).toBeVisible()
  })
})
