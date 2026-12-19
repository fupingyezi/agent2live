import type { QueryClient } from '@tanstack/react-query'
import { queryKeys } from './keys'
import type { ServerEvent } from './sse'

function invalidatePetQueries(client: QueryClient, id: string | null): void {
  void client.invalidateQueries({ queryKey: queryKeys.pets })
  if (id) void client.invalidateQueries({ queryKey: queryKeys.pet(id) })
}

export function invalidateForEvent(client: QueryClient, event: ServerEvent): void {
  // Live2D 事件沿用项目 scope；按类型前缀额外失效专用根，既保留通用项目刷新也不泄漏缓存。
  if (event.type.startsWith('live2d.')) {
    void client.invalidateQueries({ queryKey: queryKeys.live2dRoot })
  }
  if (event.type === 'live2d.model_build.handoff_ready') {
    void client.invalidateQueries({ queryKey: queryKeys.pets })
  }

  const { kind, id } = event.scope

  if (kind === 'character') {
    void client.invalidateQueries({ queryKey: queryKeys.characters })
    if (id) {
      void client.invalidateQueries({ queryKey: queryKeys.character(id) })
    }
    void client.invalidateQueries({ queryKey: queryKeys.lineages })
    if (id) {
      void client.invalidateQueries({ queryKey: queryKeys.lineage(id) })
      void client.invalidateQueries({ queryKey: queryKeys.backups(id) })
    }
    return
  }

  if (kind === 'project') {
    if (!id) return
    void client.invalidateQueries({ queryKey: queryKeys.projects })
    void client.invalidateQueries({ queryKey: queryKeys.lineages })
    void client.invalidateQueries({ queryKey: queryKeys.characters })
    return
  }

  if (kind === 'job') {
    if (id) void client.invalidateQueries({ queryKey: queryKeys.job(id) })
    return
  }

  if (kind === 'system') {
    void client.invalidateQueries({ queryKey: queryKeys.providers })
  }

  if (kind === 'pet') {
    invalidatePetQueries(client, id)
  }
}
