import React from 'react'
import { useAssetUrl } from '@studio/hooks'
import styles from './AssetCanvas.module.scss'

export interface AssetCanvasProps {
  assetId: string | null
  label: string
  empty: string
}

export const AssetCanvas: React.FC<AssetCanvasProps> = ({ assetId, label, empty }) => {
  const { url, isLoading } = useAssetUrl(assetId)
  if (isLoading) return <p className={styles.muted}>加载中…</p>
  if (url === null) return <p className={styles.muted}>{empty}</p>
  return <img className={styles.canvasImage} src={url} alt={label} />
}
