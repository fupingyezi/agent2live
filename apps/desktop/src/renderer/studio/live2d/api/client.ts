import { ApiClient } from '@studio/api'

function getLocalServiceInfo(): ReturnType<NonNullable<Window['agent2live']>['getLocalServiceInfo']> {
  const bridge = window.agent2live
  if (!bridge) return Promise.reject(new Error('agent2live preload bridge is unavailable'))
  return bridge.getLocalServiceInfo()
}

/** 工作台共用同一个客户端，鉴权与错误归一化只在构造时配置一次。 */
export const live2dApi = new ApiClient({ getLocalServiceInfo })

export function withSignal(signal?: AbortSignal): { signal?: AbortSignal } {
  return signal === undefined ? {} : { signal }
}
