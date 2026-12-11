import React from 'react'
import { useQuery } from '@tanstack/react-query'
import { PageHeader, type EmptyProps } from '@agent2live/ui-kit'
import { StudioError, StudioLoading } from '@studio/components'
import { getAbout } from '@studio/agent-management'
import styles from './AboutPage.module.scss'

export const AboutPage: React.FC<EmptyProps> = () => {
  const query = useQuery({
    queryKey: ['system', 'about'],
    queryFn: ({ signal }) => getAbout(signal)
  })
  return (
    <div className={`studio-page ${styles.page!}`}>
      <PageHeader eyebrow="设置" title="关于" description="应用版本、运行时和本地数据位置。" />
      {query.isPending ? <StudioLoading label="正在读取应用信息…" /> : null}
      {query.isError ? (
        <StudioError error={query.error} onRetry={() => void query.refetch()} />
      ) : null}
      {query.data ? (
        <dl className={styles.list!}>
          <div>
            <dt>应用版本</dt>
            <dd>{query.data.appVersion}</dd>
          </div>
          <div>
            <dt>Node</dt>
            <dd>{query.data.runtime.node}</dd>
          </div>
          <div>
            <dt>Electron</dt>
            <dd>{query.data.runtime.electron ?? '未运行在桌面外壳'}</dd>
          </div>
          <div>
            <dt>本地数据目录</dt>
            <dd>{query.data.dataDirectory}</dd>
          </div>
        </dl>
      ) : null}
    </div>
  )
}
