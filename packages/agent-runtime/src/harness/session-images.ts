import type { AgentSessionImage } from '@agent2live/contracts'
import { MEDIA_TOKEN_ESTIMATE } from '../context/tokens'
import type { AgentMessage } from '../loop/messages'
import type { AgentRunRecord } from '../ports/store'
import type { PersistedAgentEvent } from '../events/types'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []
}

function eventPayload(event: PersistedAgentEvent): Record<string, unknown> | null {
  return isRecord(event.payload) ? event.payload : null
}

function description(text: string, limit = 1_000): string {
  const normalized = text.trim().replace(/\s+/g, ' ')
  return normalized.length <= limit ? normalized : `${normalized.slice(0, limit - 1)}…`
}

/** 从消息、工具结果和最终提案中建立不含图片字节的 Session 索引。 */
export function collectSessionImages(
  runs: readonly AgentRunRecord[],
  events: readonly PersistedAgentEvent[]
): AgentSessionImage[] {
  const result = new Map<string, AgentSessionImage>()
  const byRun = new Map<string, PersistedAgentEvent[]>()
  for (const event of events) {
    const list = byRun.get(event.runId)
    if (list) list.push(event)
    else byRun.set(event.runId, [event])
  }
  const add = (image: AgentSessionImage): void => {
    const key = `${image.sessionId}:${image.assetId}`
    if (!result.has(key)) result.set(key, image)
  }
  for (const run of runs.filter((candidate) => candidate.depth === 0)) {
    const targetLayerIds = stringsOf(run.context && isRecord(run.context) ? run.context.targetLayerIds : [])
    const intent = run.context && isRecord(run.context) ? stringOf(run.context.intent) : null
    const runEvents = [...(byRun.get(run.id) ?? [])].sort((left, right) => left.seq - right.seq)
    for (const event of runEvents) {
      const payload = eventPayload(event)
      if (payload === null) continue
      if (event.kind === 'user.message') {
        const message = isRecord(payload.message) ? payload.message : null
        const text = message ? stringOf(message.text) : null
        for (const raw of stringsOf(
          Array.isArray(message?.images)
            ? message.images.flatMap((image) => (isRecord(image) ? [image.assetId] : []))
            : []
        )) {
          add({
            sessionId: run.sessionId,
            assetId: raw,
            runId: run.id,
            kind: 'user',
            description: description(`${text ?? '用户输入图片'} (assetId=${raw}, runId=${run.id})`),
            layerIds: targetLayerIds,
            createdAt: event.emittedAt
          })
        }
        continue
      }
      if (event.kind !== 'tool.result' || !isRecord(payload.result)) continue
      const before = stringOf(payload.result.beforeAssetId)
      const after = stringOf(payload.result.afterAssetId)
      if (before !== null) {
        add({
          sessionId: run.sessionId,
          assetId: before,
          runId: run.id,
          kind: 'before',
          description: description(
            `${intent ?? '图层修改'}的修改前预览 (assetId=${before}, runId=${run.id})`
          ),
          layerIds: targetLayerIds,
          createdAt: event.emittedAt
        })
      }
      if (after !== null) {
        add({
          sessionId: run.sessionId,
          assetId: after,
          runId: run.id,
          kind: 'after',
          description: description(`${intent ?? '图层修改'}的修改后预览 (assetId=${after}, runId=${run.id})`),
          layerIds: targetLayerIds,
          createdAt: event.emittedAt
        })
      }
    }
    if (run.output?.kind === 'proposal' && isRecord(run.output.payload)) {
      const operations = Array.isArray(run.output.payload.operations) ? run.output.payload.operations : []
      for (const operation of operations) {
        if (!isRecord(operation)) continue
        const layerIds =
          operation.type === 'add_layer' && isRecord(operation.layer)
            ? [stringOf(operation.layer.id)].filter((id): id is string => id !== null)
            : [stringOf(operation.layerId)].filter((id): id is string => id !== null)
        const assetIds = [
          stringOf(operation.assetId),
          stringOf(operation.previewAssetId),
          operation.type === 'add_layer' && isRecord(operation.layer)
            ? stringOf(operation.layer.previewAssetId)
            : null
        ].filter((id): id is string => id !== null)
        for (const assetId of new Set(assetIds)) {
          add({
            sessionId: run.sessionId,
            assetId,
            runId: run.id,
            kind: 'generated',
            description: description(
              `${intent ?? '图层修改'}生成的图层资产 (assetId=${assetId}, layer=${layerIds.join(',') || 'unknown'}, runId=${run.id})`
            ),
            layerIds,
            createdAt: run.finishedAt ?? run.createdAt
          })
        }
      }
    }
  }
  return [...result.values()]
}

function intentTerms(intent: string): string[] {
  const terms = new Set<string>()
  for (const match of intent.matchAll(/[A-Za-z0-9_-]{2,}/g)) terms.add(match[0].toLowerCase())
  for (const sequence of intent.matchAll(/[\u3400-\u9fff]+/g)) {
    const text = sequence[0]
    for (let length = 2; length <= Math.min(4, text.length); length += 1) {
      for (let index = 0; index + length <= text.length; index += 1) {
        terms.add(text.slice(index, index + length))
      }
    }
  }
  return [...terms]
}

function mentionsAssetId(intent: string, assetId: string): boolean {
  const escaped = assetId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^A-Za-z0-9_-])${escaped}(?=$|[^A-Za-z0-9_-])`).test(intent)
}

/** 只召回具有文本、图层或明确 assetId 证据的图片，并按图片预算累计。 */
export function selectSessionImages(input: {
  images: readonly AgentSessionImage[]
  intent: string
  targetLayerIds: readonly string[]
  imageBudgetTokens: number
}): AgentSessionImage[] {
  const targets = new Set(input.targetLayerIds)
  const terms = intentTerms(input.intent)
  const withScores = input.images.flatMap(
    (image): Array<{ image: AgentSessionImage; score: number; explicit: boolean }> => {
      const explicit = mentionsAssetId(input.intent, image.assetId)
      let score = explicit ? 1_000 : 0
      score += image.layerIds.filter((layerId) => targets.has(layerId)).length * 100
      const haystack = image.description.toLowerCase()
      score += terms.filter((term) => haystack.includes(term)).length * 10
      return score > 0 ? [{ image, score, explicit }] : []
    }
  )
  const scored = withScores.some((entry) => entry.explicit)
    ? withScores.filter((entry) => entry.explicit)
    : withScores
  scored.sort(
    (left, right) =>
      right.score - left.score ||
      right.image.createdAt - left.image.createdAt ||
      left.image.assetId.localeCompare(right.image.assetId)
  )
  const selected: AgentSessionImage[] = []
  let remaining = input.imageBudgetTokens
  for (const entry of scored) {
    if (remaining < MEDIA_TOKEN_ESTIMATE) break
    selected.push(entry.image)
    remaining -= MEDIA_TOKEN_ESTIMATE
  }
  return selected
}

/** 历史图片只保留文字占位；当前 Run 的图片不经过此函数。 */
export function stripHistoricalImages(
  messages: readonly AgentMessage[],
  images: readonly AgentSessionImage[]
): AgentMessage[] {
  const byAsset = new Map(images.map((image) => [image.assetId, image]))
  return messages.map((message) => {
    if (!message.images || message.images.length === 0) return message
    const references = message.images.map((image) => {
      const indexed = byAsset.get(image.assetId)
      return `[image omitted: imageRef=${image.assetId} | ${indexed?.description ?? 'image asset'}]`
    })
    const { images: _images, ...rest } = message
    return {
      ...rest,
      text: [message.text, ...references].filter(Boolean).join('\n')
    }
  })
}
