import React from 'react'
import type { GenerationDto } from '@studio/api'
import styles from './GenerationParamsBar.module.scss'

export interface GenerationParamsBarProps {
  generation: GenerationDto
  promptVersionNumber: number | null
  providerLabel: string
  onBackToPrompt(): void
}

export const GenerationParamsBar: React.FC<GenerationParamsBarProps> = ({
  generation,
  promptVersionNumber,
  providerLabel,
  onBackToPrompt
}) => {
  return (
    <div className={styles['wb3-params-bar']!} data-testid="wb3-generation-params">
      <div className={styles['wb3-params-list']!}>
        <span>参数</span>
        <span>模型 {providerLabel}</span>
        <span>张数 {generation.count} 张</span>
        <span>尺寸 {generation.size}</span>
        <span>种子 {generation.seed === null ? '随机' : generation.seed}</span>
        <span>提示词 第 {promptVersionNumber ?? '—'} 版</span>
      </div>
    </div>
  )
}
