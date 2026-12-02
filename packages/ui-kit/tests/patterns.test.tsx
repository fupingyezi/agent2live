import React from 'react'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TechnicalDetailsDisclosure } from '../src'

describe('technical details', () => {
  it('keeps technical evidence collapsed until requested', () => {
    render(
      <TechnicalDetailsDisclosure summary="技术详情" defaultOpen>
        <p>sha256:abc</p>
      </TechnicalDetailsDisclosure>
    )
    expect(screen.getByText('sha256:abc')).toBeVisible()
    expect(screen.getByText('技术详情').closest('details')).toHaveAttribute('open')
  })

  it('starts collapsed by default', () => {
    render(
      <TechnicalDetailsDisclosure summary="技术详情">
        <p>sha256:def</p>
      </TechnicalDetailsDisclosure>
    )
    expect(screen.getByText('技术详情').closest('details')).not.toHaveAttribute('open')
  })
})
