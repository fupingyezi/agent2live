import React, { useEffect } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { PendingToolReview } from '@agent2live/contracts'
import { Modal, Button, Banner } from '@agent2live/ui-kit'
import { ApiClient } from './http/client'
import styles from './ToolReview.module.scss'

const client = new ApiClient({ getLocalServiceInfo: () => window.agent2live.getLocalServiceInfo() })

const titles: Record<string, string> = {
  'pet.direct_chat': '桌宠对话',
  'agent.debug.chat': '调试对话',
  'artwork.prompt.suggestion': '提示词助手',
  'live2d.layers.optimize': '图层优化'
}

const reviewInstructions: Record<PendingToolReview['reviewKind'], string> = {
  network: '以下请求将发送到外部服务，请检查是否含有私人信息。',
  script: '请核对输入文件和完整脚本。脚本将在隔离环境中运行。',
  command: '请核对完整命令；命令将在隔离环境中运行。',
  generic: '请核对本次操作的范围和内容。'
}

export const ToolReview: React.FC<{ petId?: string }> = ({ petId }) => {
  const query = useQuery({
    queryKey: ['agent-tool-reviews', petId ?? 'studio'],
    queryFn: async ({ signal }) => {
      const rows = await client.request<PendingToolReview[]>('/api/v1/agent-tool-reviews', { signal })
      const candidates = rows.filter(
        (row) => !petId || (row.assistant === 'pet.direct_chat' && row.scopeId === petId)
      )
      if (signal.aborted) return null
      const id = await window.agent2live.claimToolReview(candidates.slice(0, 128).map((row) => row.id))
      return candidates.find((row) => row.id === id) ?? null
    },
    refetchInterval: 2000,
    refetchIntervalInBackground: true,
    retry: false
  })
  const action = useMutation({
    mutationFn: async ({ id, decision }: { id: string; decision: 'approved' | 'denied' }) => {
      if ((await window.agent2live.claimToolReview([id])) !== id) throw new Error('APPROVAL_OWNER_CHANGED')
      return client.request('/api/v1/agent-approvals/' + encodeURIComponent(id) + '/decide', {
        method: 'POST',
        body: { decision }
      })
    },
    onSettled: async () => {
      await query.refetch()
    }
  })
  useEffect(() => {
    return () => {
      void window.agent2live.claimToolReview([]).catch(() => undefined)
    }
  }, [petId])
  const review = query.isError ? null : query.data
  if (!review) return null
  const { id, assistant, toolId, preview, reviewKind } = review
  const canApprove = preview.trim().length > 0
  const decide = (decision: 'approved' | 'denied') => {
    if (!action.isPending && (decision === 'denied' || canApprove)) action.mutate({ id, decision })
  }
  return (
    <Modal
      key={id}
      open
      onOpenChange={(open) => {
        if (!open) decide('denied')
      }}
      busy={action.isPending}
      title={(titles[assistant] ?? assistant) + '请求使用工具'}
      footer={
        <>
          <Button variant="quiet" disabled={action.isPending} onClick={() => decide('denied')}>
            拒绝
          </Button>
          <Button busy={action.isPending} disabled={!canApprove} onClick={() => decide('approved')}>
            仅允许这次
          </Button>
        </>
      }
    >
      <strong>{toolId}</strong>
      <p>{reviewInstructions[reviewKind]}</p>
      {canApprove ? (
        <pre className={styles.preview}>{preview}</pre>
      ) : (
        <Banner tone="danger">审批预览已失效，请拒绝并重新发起请求。</Banner>
      )}
      {action.isError && action.variables?.id === id ? (
        <Banner tone="danger">审批未生效，请重试或检查运行状态。</Banner>
      ) : null}
    </Modal>
  )
}
