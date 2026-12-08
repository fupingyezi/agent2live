import type { FastifyReply, FastifyRequest } from 'fastify'
import { corsHeadersFor } from '../http/origin'
import type { EventStore } from './store'
import { formatSseFrame } from './format'
import { parseAfterCursor } from '../http/cursor'

export function openEventStream(request: FastifyRequest, reply: FastifyReply, store: EventStore): void {
  const after = parseAfterCursor((request.query as { after?: string } | undefined)?.after)
  reply.hijack()
  const raw = reply.raw
  const corsHeaders = corsHeadersFor(request.headers.origin)

  raw.writeHead(200, {
    ...corsHeaders,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-request-id': request.id,
    'x-trace-id': request.traceId,
    connection: 'keep-alive',
    'x-accel-buffering': 'no'
  })
  raw.write(': connected\n\n')

  let lastSeq = after
  let closed = false
  let live = false
  const backlog: Array<ReturnType<EventStore['append']>> = []

  const write = (event: ReturnType<EventStore['append']>): void => {
    if (closed || event.seq <= lastSeq) return
    raw.write(formatSseFrame(event))
    lastSeq = event.seq
  }

  const unsubscribe = store.subscribe((event) => {
    if (!live) backlog.push(event)
    else write(event)
  })

  const pageSize = 500
  let caughtUp = false
  while (!caughtUp) {
    const batch = store.listAfter(lastSeq, pageSize)
    for (const event of batch) write(event)
    caughtUp = batch.length < pageSize
  }
  live = true
  for (const event of backlog) write(event)

  const heartbeat = setInterval(() => {
    if (!closed) raw.write(': ping\n\n')
  }, 15_000)
  heartbeat.unref()

  const close = (): void => {
    if (closed) return
    closed = true
    clearInterval(heartbeat)
    unsubscribe()
    raw.end()
  }
  request.raw.on('close', close)
  request.raw.on('error', close)
}
