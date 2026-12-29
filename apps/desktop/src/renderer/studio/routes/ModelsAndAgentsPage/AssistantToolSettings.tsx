import React from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { AssistantToolStatus, ToolSetting } from '@agent2live/contracts'
import { Banner, Switch } from '@agent2live/ui-kit'
import { ApiClient } from '@renderer/shared'
import { ResourceCard } from '@studio/agent-management'
import styles from './ModelsAndAgentsPage.module.scss'

const client = new ApiClient({ getLocalServiceInfo: () => window.agent2live.getLocalServiceInfo() })

const key = ['assistant-tool-settings'] as const

const titles = {
  'pet.direct_chat': '桌宠对话',
  'agent.debug.chat': '调试助手',
  'artwork.prompt.suggestion': '提示词助手',
  'live2d.layers.optimize': '图层优化'
}

const features = {
  files: '文件读取',
  web: '联网搜索',
  sandbox: '脚本沙箱',
  task: '待办提醒',
  memory: '记忆',
  bash: 'Bash 命令沙箱'
}

export const AssistantToolSettings: React.FC = () => {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => client.request<AssistantToolStatus[]>('/api/v1/agent-tool-settings', { signal }),
    retry: false
  })
  const patch = useMutation({
    mutationFn: (body: ToolSetting) =>
      client.request<AssistantToolStatus[]>('/api/v1/agent-tool-settings', { method: 'PATCH', body }),
    onSuccess: (rows) => queryClient.setQueryData(key, rows),
    onSettled: () => queryClient.invalidateQueries({ queryKey: key })
  })
  if (!Array.isArray(query.data))
    return query.isError ? <Banner tone="danger">无法读取助手工具设置。</Banner> : null
  return (
    <ResourceCard title="助手工具">
      {patch.isError ? <Banner tone="danger">设置未保存，已重新读取当前配置。</Banner> : null}
      {query.data.map((row) => (
        <div className={styles.setting!} key={`${row.assistant}:${row.feature}`}>
          <span>
            <strong>
              {titles[row.assistant]} · {features[row.feature]}
            </strong>
            {row.reason ? <small>{row.reason}</small> : null}
          </span>
          <Switch
            aria-label={`${titles[row.assistant]} ${features[row.feature]}`}
            checked={row.enabled}
            disabled={patch.isPending}
            onCheckedChange={(enabled) =>
              patch.mutate({ assistant: row.assistant, feature: row.feature, enabled, version: row.version })
            }
          />
        </div>
      ))}
    </ResourceCard>
  )
}
