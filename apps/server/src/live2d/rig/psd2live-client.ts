import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { AppError } from '../../errors'

/** 绑定器只能通过这些方法操作 PSD2Live；其余 MCP 能力一律不暴露给构建流程。 */
export const PSD2LIVE_TOOL_ALLOWLIST = [
  'project_import_psd',
  'project_export_target',
  'job_wait',
  'job_get',
  'rig.read_state',
  'rig.preview_proposals'
] as const

export type Psd2LiveTool = (typeof PSD2LIVE_TOOL_ALLOWLIST)[number]

/** 单次工具结果文本上限；超出说明对端在返回文件正文而不是结构化摘要。 */
const MAX_TOOL_PAYLOAD_BYTES = 16 * 1024 * 1024

const MAX_TOOL_PAGES = 20

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000

const DEFAULT_CALL_TIMEOUT_MS = 60_000

const DEFAULT_WAIT_SLICE_MS = 10_000

const DEFAULT_POLL_INTERVAL_MS = 1_000

const SUCCEEDED_JOB_STATUSES = new Set(['succeeded', 'completed', 'success'])

const FAILED_JOB_STATUSES = new Set(['failed', 'error', 'cancelled', 'canceled'])

const PENDING_JOB_STATUSES = new Set(['queued', 'pending', 'running', 'processing', 'waiting'])

const REASON_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/

const importStartSchema = z
  .object({
    id: z.string().min(1).max(128).optional(),
    project_id: z.string().min(1).max(128).optional(),
    state: z.unknown().optional(),
    layers: z.unknown().optional()
  })
  .passthrough()

const importResultSchema = z
  .object({
    project_id: z.string().min(1).max(128),
    state: z.unknown().optional(),
    layers: z.unknown().optional()
  })
  .passthrough()

const jobStartSchema = z.object({ id: z.string().min(1).max(128) }).passthrough()

const jobStateSchema = z
  .object({
    status: z.string().min(1).max(32),
    result: z.unknown().optional()
  })
  .passthrough()

const readStateSchema = z
  .object({
    project_id: z.string().min(1).max(128).optional(),
    state: z.unknown().refine((value) => value !== undefined, { message: 'missing state' })
  })
  .passthrough()

const previewProposalsSchema = z
  .object({
    proposals: z.array(z.unknown()).optional(),
    preview: z.unknown().optional()
  })
  .passthrough()

export interface Psd2LiveServerInfo {
  name: string
  version: string
}

export interface Psd2LiveCallOptions {
  signal: AbortSignal
  timeoutMs?: number
}

export interface Psd2LiveWaitOptions {
  signal: AbortSignal
  /** 整体等待上限；超过即视为构建超时。 */
  timeoutMs: number
  /** 单次 job_wait/job_get 调用的上限。 */
  callTimeoutMs?: number
  maxWaitSliceMs?: number
  pollIntervalMs?: number
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

export interface Psd2LiveImportOptions extends Psd2LiveCallOptions {
  waitTimeoutMs?: number
  callTimeoutMs?: number
  maxWaitSliceMs?: number
  pollIntervalMs?: number
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

export interface Psd2LiveImportRequest {
  path: string
  discardUnsaved?: boolean
  modifiers?: string
}

export interface Psd2LiveImportResult {
  projectId: string
  /** PSD2Live 工作区状态是不透明字符串，后续导出必须原样回传。 */
  state: string
  layers?: unknown
  importJobId?: string
}

export interface Psd2LiveExportTargetRequest {
  projectId: string
  state: string
  target: string
  outputDirectory: string
}

export interface Psd2LiveReadStateRequest {
  projectId?: string
}

export interface Psd2LiveReadStateResult {
  projectId?: string
  state: unknown
}

export interface Psd2LiveClient {
  serverInfo(): Psd2LiveServerInfo
  hasTool(name: string): boolean
  callTool(
    name: string,
    request: Record<string, unknown>,
    options: Psd2LiveCallOptions
  ): Promise<Record<string, unknown>>
  importPsd(request: Psd2LiveImportRequest, options: Psd2LiveImportOptions): Promise<Psd2LiveImportResult>
  exportTarget(request: Psd2LiveExportTargetRequest, options: Psd2LiveCallOptions): Promise<{ jobId: string }>
  waitForJob(jobId: string, options: Psd2LiveWaitOptions): Promise<Record<string, unknown>>
  readState(request: Psd2LiveReadStateRequest, options: Psd2LiveCallOptions): Promise<Psd2LiveReadStateResult>
  previewProposals(
    request: Record<string, unknown>,
    options: Psd2LiveCallOptions
  ): Promise<Record<string, unknown>>
  close(): Promise<void>
}

export interface Psd2LiveConnectOptions {
  url: string
  token: string
  clientName?: string
  clientVersion?: string
  connectTimeoutMs?: number
  idFactory?: () => string
}

interface RawToolResult {
  content: unknown
  structuredContent?: unknown
  isError: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function bounded(value: string, max: number): string {
  const compact = value.replace(/\s+/g, ' ').trim()
  return (compact.length === 0 ? 'unknown' : compact).slice(0, max)
}

function unavailable(reason: string): AppError {
  return new AppError('LIVE2D_BINDER_UNAVAILABLE', { reason: bounded(reason, 200) })
}

function failed(step: string, reason: string): AppError {
  return new AppError('LIVE2D_BINDER_FAILED', {
    step: bounded(step, 32),
    reason: bounded(reason, 200)
  })
}

function cancelled(step: string): AppError {
  return new AppError('LIVE2D_BINDER_CANCELLED', { step: bounded(step, 32) })
}

function timeout(step: string, timeoutMs: number): AppError {
  const details: Record<string, unknown> = { step: bounded(step, 32) }
  if (Number.isInteger(timeoutMs) && timeoutMs > 0) details['timeoutMs'] = timeoutMs
  return new AppError('LIVE2D_BINDER_TIMEOUT', details)
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isInteger(value) || value <= 0) return fallback
  return value
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (!isRecord(item)) continue
    if (item['type'] === 'text' && typeof item['text'] === 'string') parts.push(item['text'])
  }
  return parts.join('\n')
}

function isRequestTimeoutError(error: unknown): boolean {
  if (error instanceof McpError) return error.code === ErrorCode.RequestTimeout
  return isRecord(error) && error['code'] === ErrorCode.RequestTimeout
}

function httpStatusOf(error: unknown): number | null {
  if (error instanceof StreamableHTTPError) return error.code ?? null
  if (!isRecord(error)) return null
  const code = error['code']
  return typeof code === 'number' ? code : null
}

function isAuthError(error: unknown): boolean {
  const status = httpStatusOf(error)
  return status === 401 || status === 403
}

function connectError(error: unknown): AppError {
  if (isAuthError(error)) return unavailable('auth_failed')
  const status = httpStatusOf(error)
  if (status === 404 || status === 405) return unavailable('endpoint_not_found')
  if (isRequestTimeoutError(error)) return unavailable('connect_timeout')
  return unavailable('connect_failed')
}

function sanitizedJobReason(status: string): string {
  const compact = status
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .slice(0, 40)
  return compact.length === 0 ? 'job_failed' : `job_${compact}`
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('ABORTED'))
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      reject(new Error('ABORTED'))
    }
    timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      Math.max(0, ms)
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** 调用方取消与传输层错误可能同时到达；先返回的拒绝必须能区分是谁触发的。 */
async function raceAbort<T>(operation: Promise<T>, signal: AbortSignal, onAbort: () => Error): Promise<T> {
  if (signal.aborted) throw onAbort()
  let remove = (): void => undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    const listener = (): void => reject(onAbort())
    signal.addEventListener('abort', listener, { once: true })
    remove = () => signal.removeEventListener('abort', listener)
  })
  try {
    return await Promise.race([operation, aborted])
  } finally {
    remove()
  }
}

function parseResult<T>(schema: z.ZodType<T>, payload: Record<string, unknown>): T {
  const parsed = schema.safeParse(payload)
  if (!parsed.success) throw failed('protocol', 'malformed_result')
  return parsed.data
}

function requireAllowlisted(name: string): asserts name is Psd2LiveTool {
  if (!(PSD2LIVE_TOOL_ALLOWLIST as readonly string[]).includes(name)) {
    throw failed('protocol', 'tool_not_allowed')
  }
}

function requireWorkspaceState(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw failed('protocol', 'workspace_state_invalid')
  }
  return value
}

function directImportResult(
  projectId: string,
  state: string,
  layers: unknown,
  importJobId: string | null
): Psd2LiveImportResult {
  return {
    projectId,
    state,
    ...(layers === undefined ? {} : { layers }),
    ...(importJobId === null ? {} : { importJobId })
  }
}

class SdkPsd2LiveClient implements Psd2LiveClient {
  private closed = false

  constructor(
    private readonly client: Client,
    private readonly toolNames: ReadonlySet<string>,
    private readonly info: Psd2LiveServerInfo,
    private readonly nextRequestId: () => string
  ) {}

  serverInfo(): Psd2LiveServerInfo {
    return { name: this.info.name, version: this.info.version }
  }

  hasTool(name: string): boolean {
    return this.toolNames.has(name)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.client.close().catch(() => undefined)
  }

  async callTool(
    name: string,
    request: Record<string, unknown>,
    options: Psd2LiveCallOptions
  ): Promise<Record<string, unknown>> {
    requireAllowlisted(name)
    if (!this.toolNames.has(name)) throw unavailable('tool_missing')
    const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_CALL_TIMEOUT_MS)
    const body = { request_id: this.nextRequestId(), ...request }
    const raw = await this.invoke(name, body, options, timeoutMs)
    return this.parsePayload(raw)
  }

  async importPsd(
    request: Psd2LiveImportRequest,
    options: Psd2LiveImportOptions
  ): Promise<Psd2LiveImportResult> {
    if (!this.toolNames.has('project_import_psd')) throw unavailable('tool_missing')
    const start = parseResult(
      importStartSchema,
      await this.callTool(
        'project_import_psd',
        {
          path: request.path,
          discard_unsaved: request.discardUnsaved ?? true,
          modifiers: request.modifiers ?? 'recommended'
        },
        {
          signal: options.signal,
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
        }
      )
    )
    let projectId = start.project_id
    let state: unknown = start.state
    let layers = start.layers
    let importJobId: string | null = null
    if (projectId === undefined || state === undefined) {
      if (start.id === undefined) throw failed('protocol', 'malformed_result')
      importJobId = start.id
      const completed = parseResult(
        importResultSchema,
        await this.waitForJob(start.id, {
          signal: options.signal,
          timeoutMs: options.waitTimeoutMs ?? options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
          ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
          ...(options.maxWaitSliceMs === undefined ? {} : { maxWaitSliceMs: options.maxWaitSliceMs }),
          ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.sleep === undefined ? {} : { sleep: options.sleep })
        })
      )
      projectId = completed.project_id
      state = completed.state ?? state
      layers = completed.layers ?? layers
      if (state === undefined) {
        const read = await this.readState(
          { projectId },
          {
            signal: options.signal,
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
          }
        )
        state = read.state
      }
    }
    if (projectId === undefined) {
      throw failed('protocol', 'malformed_result')
    }
    return directImportResult(projectId, requireWorkspaceState(state), layers, importJobId)
  }

  async exportTarget(
    request: Psd2LiveExportTargetRequest,
    options: Psd2LiveCallOptions
  ): Promise<{ jobId: string }> {
    if (!this.toolNames.has('project_export_target')) throw unavailable('tool_missing')
    const started = parseResult(
      jobStartSchema,
      await this.callTool(
        'project_export_target',
        {
          project_id: request.projectId,
          state: request.state,
          target: request.target,
          output_directory: request.outputDirectory
        },
        options
      )
    )
    return { jobId: started.id }
  }

  async waitForJob(jobId: string, options: Psd2LiveWaitOptions): Promise<Record<string, unknown>> {
    const waitTool: Psd2LiveTool | null = this.toolNames.has('job_wait')
      ? 'job_wait'
      : this.toolNames.has('job_get')
        ? 'job_get'
        : null
    if (waitTool === null) throw unavailable('job_tool_missing')
    const now = options.now ?? Date.now
    const sleep = options.sleep ?? abortableSleep
    const totalTimeoutMs = positiveInt(options.timeoutMs, DEFAULT_CALL_TIMEOUT_MS)
    const deadline = now() + totalTimeoutMs
    const maxSliceMs = positiveInt(options.maxWaitSliceMs, DEFAULT_WAIT_SLICE_MS)
    const pollIntervalMs = positiveInt(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS)
    for (;;) {
      if (options.signal.aborted) throw cancelled('mcp_call')
      const remaining = deadline - now()
      if (remaining <= 0) throw timeout('mcp_call', totalTimeoutMs)
      const slice = Math.max(1, Math.min(maxSliceMs, remaining))
      // job_wait 可能一直挂起到服务端超时；单次调用必须短于整体等待上限。
      const callTimeoutMs =
        options.callTimeoutMs ?? Math.max(slice + 1_000, Math.min(totalTimeoutMs + 1_000, 60_000))
      const request = waitTool === 'job_wait' ? { job_id: jobId, wait_ms: slice } : { job_id: jobId }
      const job = parseResult(
        jobStateSchema,
        await this.callTool(waitTool, request, {
          signal: options.signal,
          timeoutMs: callTimeoutMs
        })
      )
      const status = job.status.toLowerCase()
      if (FAILED_JOB_STATUSES.has(status)) throw failed('mcp_call', sanitizedJobReason(status))
      if (SUCCEEDED_JOB_STATUSES.has(status)) {
        return isRecord(job.result) ? job.result : job
      }
      if (!PENDING_JOB_STATUSES.has(status) && job.result !== undefined) {
        return isRecord(job.result) ? job.result : job
      }
      const remainingAfter = deadline - now()
      if (remainingAfter <= 0) throw timeout('mcp_call', totalTimeoutMs)
      try {
        await sleep(Math.min(pollIntervalMs, remainingAfter), options.signal)
      } catch {
        if (options.signal.aborted) throw cancelled('mcp_call')
        throw failed('mcp_call', 'wait_failed')
      }
    }
  }

  async readState(
    request: Psd2LiveReadStateRequest,
    options: Psd2LiveCallOptions
  ): Promise<Psd2LiveReadStateResult> {
    if (!this.toolNames.has('rig.read_state')) throw unavailable('tool_missing')
    const payload = parseResult(
      readStateSchema,
      await this.callTool(
        'rig.read_state',
        request.projectId === undefined ? {} : { project_id: request.projectId },
        options
      )
    )
    return {
      ...(payload.project_id === undefined ? {} : { projectId: payload.project_id }),
      state: payload.state
    }
  }

  async previewProposals(
    request: Record<string, unknown>,
    options: Psd2LiveCallOptions
  ): Promise<Record<string, unknown>> {
    if (!this.toolNames.has('rig.preview_proposals')) throw unavailable('tool_missing')
    return parseResult(previewProposalsSchema, await this.callTool('rig.preview_proposals', request, options))
  }

  private async invoke(
    name: Psd2LiveTool,
    request: Record<string, unknown>,
    options: Psd2LiveCallOptions,
    timeoutMs: number
  ): Promise<RawToolResult> {
    if (options.signal.aborted) throw cancelled('mcp_call')
    const controller = new AbortController()
    const combined = AbortSignal.any([options.signal, controller.signal])
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const invocation = this.client.callTool({ name, arguments: { request } }, undefined, {
      signal: combined,
      timeout: timeoutMs
    }) as Promise<RawToolResult>
    invocation.catch(() => undefined)
    try {
      return await raceAbort(invocation, combined, () => {
        if (options.signal.aborted && !timedOut) return cancelled('mcp_call')
        if (timedOut) return timeout('mcp_call', timeoutMs)
        return failed('mcp_call', 'transport_error')
      })
    } catch (error) {
      if (error instanceof AppError) throw error
      if (options.signal.aborted && !timedOut) throw cancelled('mcp_call')
      if (timedOut || isRequestTimeoutError(error)) throw timeout('mcp_call', timeoutMs)
      if (isAuthError(error)) throw unavailable('auth_failed')
      const status = httpStatusOf(error)
      if (status === 404 || status === 405) throw unavailable('endpoint_not_found')
      throw failed('mcp_call', 'transport_error')
    } finally {
      clearTimeout(timer)
    }
  }

  private parsePayload(raw: RawToolResult): Record<string, unknown> {
    if (raw.isError) throw failed('protocol', 'tool_error')
    let payload: unknown
    if (raw.structuredContent !== undefined) {
      payload = raw.structuredContent
    } else {
      const text = textOf(raw.content)
      if (text.length === 0) throw failed('protocol', 'empty_result')
      if (Buffer.byteLength(text, 'utf8') > MAX_TOOL_PAYLOAD_BYTES) {
        throw failed('protocol', 'result_too_large')
      }
      try {
        payload = JSON.parse(text) as unknown
      } catch {
        throw failed('protocol', 'malformed_result')
      }
    }
    if (!isRecord(payload)) throw failed('protocol', 'malformed_result')
    if (payload['ok'] === false) {
      const error = payload['error']
      const code = isRecord(error) && typeof error['code'] === 'string' ? error['code'] : ''
      throw failed('protocol', REASON_PATTERN.test(code) ? code : 'tool_rejected')
    }
    const data = payload['data']
    return isRecord(data) ? data : payload
  }
}

async function listToolNames(client: Client): Promise<ReadonlySet<string>> {
  const names = new Set<string>()
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
    const result = await client.listTools(cursor === undefined ? undefined : { cursor })
    for (const tool of result.tools) names.add(tool.name)
    if (result.nextCursor === undefined) return names
    if (seenCursors.has(result.nextCursor)) break
    seenCursors.add(result.nextCursor)
    cursor = result.nextCursor
  }
  return names
}

/**
 * 连接 PSD2Live 的 MCP 端点。鉴权、协议错误与结果格式都在这里收敛为稳定错误码，
 * 上层构建流程不需要理解 Streamable HTTP 或 MCP 错误形状。
 */
export async function connectPsd2Live(options: Psd2LiveConnectOptions): Promise<Psd2LiveClient> {
  if (options.token.trim().length === 0) throw unavailable('auth_missing')
  let transport: Transport
  try {
    transport = new StreamableHTTPClientTransport(new URL(options.url), {
      requestInit: { headers: { authorization: `Bearer ${options.token}` } }
    })
  } catch {
    throw unavailable('invalid_endpoint')
  }
  const client = new Client(
    {
      name: options.clientName ?? 'agent2live-binder',
      version: options.clientVersion ?? '0.1.0'
    },
    { capabilities: {} }
  )
  try {
    await client.connect(transport, {
      timeout: positiveInt(options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)
    })
  } catch (error) {
    await client.close().catch(() => undefined)
    throw connectError(error)
  }
  let toolNames: ReadonlySet<string>
  try {
    toolNames = await listToolNames(client)
  } catch (error) {
    await client.close().catch(() => undefined)
    throw connectError(error)
  }
  const server = client.getServerVersion()
  const idFactory = options.idFactory ?? (() => `psd2live-${randomUUID()}`)
  return new SdkPsd2LiveClient(
    client,
    toolNames,
    { name: server?.name ?? '', version: server?.version ?? '' },
    idFactory
  )
}
