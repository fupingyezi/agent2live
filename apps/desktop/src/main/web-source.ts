import { isId, webSourceSchema, type LocalServiceInfo } from '@agent2live/contracts'

/** 渲染端只传运行和来源标识，浏览器地址始终从宿主记录读取。 */
export async function resolveWebSource(
  info: LocalServiceInfo | null,
  runId: unknown,
  sourceId: unknown,
  request: typeof fetch = fetch
) {
  if (!info || typeof runId !== 'string' || !isId('agentRun', runId) || typeof sourceId !== 'string')
    throw new Error('REQUEST_INVALID')
  const response = await request(info.baseUrl + '/api/v1/agent-runs/' + runId + '/web-sources', {
    headers: { authorization: 'Bearer ' + info.token },
    redirect: 'error',
    signal: AbortSignal.timeout(5000)
  })
  if (!response.ok) throw new Error('RESOURCE_NOT_FOUND')
  const { sources } = (await response.json()) as { sources: unknown }
  const source = webSourceSchema
    .array()
    .parse(sources)
    .find((item) => item.sourceId === sourceId)
  if (!source) throw new Error('RESOURCE_NOT_FOUND')
  const url = new URL(source.url)
  if (url.protocol !== 'https:' || url.username || url.password || url.port)
    throw new Error('REQUEST_INVALID')
  return url.href
}
