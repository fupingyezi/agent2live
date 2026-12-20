import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { AppError } from '../../../platform/errors'

/** 单次工具结果文本上限；超出说明对端在返回文件正文而不是结构化摘要。 */
const MAX_TOOL_PAYLOAD_BYTES = 16 * 1024 * 1024

const MAX_IMAGE_BYTES = 4 * 1024 * 1024

const MAX_TOOL_PAGES = 20

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000

const DEFAULT_CALL_TIMEOUT_MS = 60_000

const DEFAULT_WAIT_SLICE_MS = 30_000

/** job_wait 的服务端上限是 30 秒；单次调用必须留出传输余量。 */
const MAX_JOB_WAIT_MS = 30_000

const JOB_WAIT_MARGIN_MS = 10_000

const DEFAULT_POLL_INTERVAL_MS = 1_000

const SUCCEEDED_JOB_STATUSES = new Set(['succeeded', 'completed', 'success'])

const FAILED_JOB_STATUSES = new Set(['failed', 'error', 'cancelled', 'canceled'])

const REASON_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/

const inspectDataSchema = z
  .object({
    state: z.string().min(1),
    project_id: z.string().min(1).max(128).nullable().optional(),
    loaded: z.boolean().optional()
  })
  .passthrough()

const jobDataSchema = z
  .object({
    id: z.string().min(1).max(128),
    status: z.string().min(1).max(32),
    terminal: z.boolean().optional(),
    result: z.unknown().optional(),
    error: z.unknown().optional()
  })
  .passthrough()

export interface Psd2LiveServerInfo {
  name: string
  version: string
}

export interface Psd2LiveCallOptions {
  onImage?: ((bytes: Buffer) => void) | undefined
  signal: AbortSignal
  timeoutMs?: number
}

export interface Psd2LiveWaitOptions {
  onImage?: ((bytes: Buffer) => void) | undefined
  signal: AbortSignal
  /** 整体等待上限；超过即视为构建超时。 */
  timeoutMs: number
  /** 单次 job_wait 调用的上限。 */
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
  archive?: boolean
}

export interface Psd2LiveImportResult {
  projectId: string
  /** 工作区状态是不透明字符串，导出必须原样回传。 */
  state: string
  layers?: unknown
  importJobId?: string
}

export interface Psd2LiveExportTargetRequest {
  state: string
  target: string
  outputDirectory: string
  settings?: Record<string, string>
}

export interface Psd2LiveWorkspaceInspection {
  projectId: string | null
  state: string
  loaded: boolean
}

export interface Psd2LiveReadStateResult {
  projectId?: string
  state: string
}

interface ToolDescriptor {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface Psd2LiveClient {
  listTools?(): ToolDescriptor[]
  invokeDiscovered?(
    name: string,
    args: Record<string, unknown>,
    options: Psd2LiveCallOptions
  ): Promise<{ content: unknown; isError: boolean }>
  serverInfo(): Psd2LiveServerInfo
  hasTool(name: string): boolean
  callTool(
    name: string,
    args: Record<string, unknown>,
    options: Psd2LiveCallOptions
  ): Promise<Record<string, unknown>>
  callOperation(
    operation: string,
    request: Record<string, unknown>,
    options: Psd2LiveCallOptions,
    waitMs?: number
  ): Promise<Record<string, unknown>>
  inspectWorkspace(options: Psd2LiveCallOptions): Promise<Psd2LiveWorkspaceInspection>
  importPsd(request: Psd2LiveImportRequest, options: Psd2LiveImportOptions): Promise<Psd2LiveImportResult>
  exportTarget(request: Psd2LiveExportTargetRequest, options: Psd2LiveCallOptions): Promise<{ jobId: string }>
  waitForJob(jobId: string, options: Psd2LiveWaitOptions): Promise<Record<string, unknown>>
  readState(request: { projectId?: string }, options: Psd2LiveCallOptions): Promise<Psd2LiveReadStateResult>
  workspace(
    operation: string,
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

interface ParsedJob {
  id: string
  status: string
  terminal: boolean
  result: unknown
  errorCode: string | null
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

function sanitizedReason(value: string): string {
  const compact = value
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/^_+|_+$/g, '')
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

function requireWorkspaceState(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw failed('protocol', 'workspace_state_invalid')
  }
  return value
}

function parseJob(payload: Record<string, unknown>): ParsedJob {
  const parsed = jobDataSchema.safeParse(payload)
  if (!parsed.success) throw failed('protocol', 'malformed_result')
  const status = parsed.data.status.toLowerCase()
  const errorCode =
    isRecord(parsed.data.error) && typeof parsed.data.error['code'] === 'string'
      ? parsed.data.error['code']
      : null
  return {
    id: parsed.data.id,
    status,
    terminal:
      parsed.data.terminal === true || SUCCEEDED_JOB_STATUSES.has(status) || FAILED_JOB_STATUSES.has(status),
    result: parsed.data.result,
    errorCode
  }
}

function failureReason(job: ParsedJob): string {
  return sanitizedReason(job.errorCode === null ? job.status : job.errorCode)
}

function invocationError(
  error: unknown,
  options: Psd2LiveCallOptions,
  timedOut: boolean,
  timeoutMs: number
): AppError {
  if (error instanceof AppError) return error
  if (options.signal.aborted && !timedOut) return cancelled('mcp_call')
  if (timedOut || isRequestTimeoutError(error)) return timeout('mcp_call', timeoutMs)
  if (isAuthError(error)) return unavailable('auth_failed')
  const status = httpStatusOf(error)
  if (status === 404 || status === 405) return unavailable('endpoint_not_found')
  return failed('mcp_call', 'transport_error')
}

class SdkPsd2LiveClient implements Psd2LiveClient {
  private closed = false

  constructor(
    private readonly client: Client,
    private readonly toolNames: ReadonlyMap<string, ToolDescriptor>,
    private readonly info: Psd2LiveServerInfo,
    private readonly nextRequestId: () => string
  ) {}

  serverInfo(): Psd2LiveServerInfo {
    return { name: this.info.name, version: this.info.version }
  }

  hasTool(name: string): boolean {
    return this.toolNames.has(name)
  }

  listTools() {
    return [...this.toolNames.values()]
  }

  async invokeDiscovered(name: string, args: Record<string, unknown>, options: Psd2LiveCallOptions) {
    const raw = await this.invoke(name, args, options, options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS)
    collectImages(raw, options)
    return { content: raw.structuredContent ?? textOf(raw.content), isError: raw.isError === true }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.client.close().catch(() => undefined)
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: Psd2LiveCallOptions
  ): Promise<Record<string, unknown>> {
    const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_CALL_TIMEOUT_MS)
    const raw = await this.invoke(name, args, options, timeoutMs)
    const payload = this.parsePayload(raw)
    collectImages(raw, options)
    return payload
  }

  async callOperation(
    operation: string,
    request: Record<string, unknown>,
    options: Psd2LiveCallOptions,
    waitMs?: number
  ): Promise<Record<string, unknown>> {
    const args: Record<string, unknown> = { operation, request }
    if (waitMs !== undefined) args['wait_ms'] = waitMs
    return this.callTool('workspace_call', args, options)
  }

  async inspectWorkspace(options: Psd2LiveCallOptions): Promise<Psd2LiveWorkspaceInspection> {
    const payload = await this.callTool('workspace_inspect', { request: { scope: 'project' } }, options)
    const parsed = inspectDataSchema.safeParse(payload)
    if (!parsed.success) throw failed('protocol', 'workspace_state_invalid')
    const projectId = parsed.data.project_id ?? null
    return {
      projectId,
      state: parsed.data.state,
      loaded: parsed.data.loaded ?? projectId !== null
    }
  }

  async importPsd(
    request: Psd2LiveImportRequest,
    options: Psd2LiveImportOptions
  ): Promise<Psd2LiveImportResult> {
    const inspected = await this.inspectWorkspace({
      signal: options.signal,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
    })
    const started = await this.callOperation(
      request.archive ? 'project_open' : 'project_import_psd',
      {
        request_id: this.nextRequestId(),
        path: request.path,
        discard_unsaved: request.discardUnsaved ?? true,
        project_id: inspected.projectId,
        state: inspected.state
      },
      {
        signal: options.signal,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
      }
    )
    const job = parseJob(started)
    const result = await this.resolveJob(job, {
      signal: options.signal,
      timeoutMs: options.waitTimeoutMs ?? options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
      ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
      ...(options.maxWaitSliceMs === undefined ? {} : { maxWaitSliceMs: options.maxWaitSliceMs }),
      ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.sleep === undefined ? {} : { sleep: options.sleep })
    })
    const projectId = result['project_id']
    if (typeof projectId !== 'string' || projectId.length === 0) {
      throw failed('protocol', 'malformed_result')
    }
    const state = requireWorkspaceState(result['state'])
    const layers = result['layers']
    return {
      projectId,
      state,
      ...(layers === undefined ? {} : { layers }),
      importJobId: job.id
    }
  }

  async exportTarget(
    request: Psd2LiveExportTargetRequest,
    options: Psd2LiveCallOptions
  ): Promise<{ jobId: string }> {
    const started = await this.callOperation(
      'project_export_target',
      {
        request_id: this.nextRequestId(),
        state: requireWorkspaceState(request.state),
        target: request.target,
        output_directory: request.outputDirectory,
        ...(request.settings === undefined ? {} : { settings: request.settings })
      },
      options
    )
    return { jobId: parseJob(started).id }
  }

  async waitForJob(jobId: string, options: Psd2LiveWaitOptions): Promise<Record<string, unknown>> {
    const now = options.now ?? Date.now
    const sleep = options.sleep ?? abortableSleep
    const totalTimeoutMs = positiveInt(options.timeoutMs, DEFAULT_CALL_TIMEOUT_MS)
    const deadline = now() + totalTimeoutMs
    const maxSliceMs = Math.min(positiveInt(options.maxWaitSliceMs, DEFAULT_WAIT_SLICE_MS), MAX_JOB_WAIT_MS)
    const pollIntervalMs = positiveInt(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS)
    for (;;) {
      if (options.signal.aborted) throw cancelled('mcp_call')
      const remaining = deadline - now()
      if (remaining <= 0) throw timeout('mcp_call', totalTimeoutMs)
      const slice = Math.max(1, Math.min(maxSliceMs, remaining))
      // job_wait 会挂起到服务端等待上限；调用超时必须长于等待切片。
      const callTimeoutMs = positiveInt(
        options.callTimeoutMs,
        Math.min(totalTimeoutMs + JOB_WAIT_MARGIN_MS, slice + JOB_WAIT_MARGIN_MS)
      )
      const payload = await this.callOperation(
        'job_wait',
        { id: jobId, timeout_ms: slice },
        {
          signal: options.signal,
          timeoutMs: callTimeoutMs,
          onImage: options.onImage
        }
      )
      const job = parseJob(payload)
      if (FAILED_JOB_STATUSES.has(job.status)) throw failed('mcp_call', failureReason(job))
      if (job.terminal) {
        if (!isRecord(job.result)) throw failed('protocol', 'job_result_missing')
        return job.result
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
    _request: { projectId?: string },
    options: Psd2LiveCallOptions
  ): Promise<Psd2LiveReadStateResult> {
    const inspected = await this.inspectWorkspace(options)
    return {
      ...(inspected.projectId === null ? {} : { projectId: inspected.projectId }),
      state: inspected.state
    }
  }

  async workspace(operation: string, request: Record<string, unknown>, options: Psd2LiveCallOptions) {
    const data = await this.callOperation(operation, request, options)
    if (!jobDataSchema.safeParse(data).success) return data
    return this.resolveJob(parseJob(data), {
      ...options,
      timeoutMs: options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
    })
  }

  private async resolveJob(job: ParsedJob, options: Psd2LiveWaitOptions): Promise<Record<string, unknown>> {
    if (FAILED_JOB_STATUSES.has(job.status)) throw failed('mcp_call', failureReason(job))
    if (job.terminal) {
      if (!isRecord(job.result)) throw failed('protocol', 'job_result_missing')
      return job.result
    }
    return this.waitForJob(job.id, options)
  }

  private async invoke(
    name: string,
    args: Record<string, unknown>,
    options: Psd2LiveCallOptions,
    timeoutMs: number
  ): Promise<RawToolResult> {
    if (!this.hasTool(name)) throw unavailable('tool_missing')
    if (options.signal.aborted) throw cancelled('mcp_call')
    const controller = new AbortController()
    const combined = AbortSignal.any([options.signal, controller.signal])
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const invocation = this.client.callTool({ name, arguments: args }, undefined, {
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
      throw invocationError(error, options, timedOut, timeoutMs)
    } finally {
      clearTimeout(timer)
    }
  }

  private parsePayload(raw: RawToolResult): Record<string, unknown> {
    let payload: unknown
    if (raw.structuredContent !== undefined) {
      payload = raw.structuredContent
    } else {
      const text = textOf(raw.content)
      if (text.length === 0) throw failed('protocol', raw.isError ? 'tool_error' : 'empty_result')
      if (Buffer.byteLength(text, 'utf8') > MAX_TOOL_PAYLOAD_BYTES) {
        throw failed('protocol', 'result_too_large')
      }
      try {
        payload = JSON.parse(text) as unknown
      } catch {
        throw failed('protocol', raw.isError ? 'tool_error' : 'malformed_result')
      }
    }
    if (!isRecord(payload)) throw failed('protocol', 'malformed_result')
    if (payload['ok'] === false) {
      const error = payload['error']
      const code = isRecord(error) && typeof error['code'] === 'string' ? error['code'] : ''
      throw failed('protocol', REASON_PATTERN.test(code) ? code : 'tool_rejected')
    }
    if (raw.isError) throw failed('protocol', 'tool_error')
    const data = payload['data']
    if (!isRecord(data)) throw failed('protocol', 'malformed_result')
    return data
  }
}

async function listTools(client: Client) {
  const names = new Map<string, ToolDescriptor>()
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
    const result = await client.listTools(cursor === undefined ? undefined : { cursor })
    for (const tool of result.tools)
      names.set(tool.name, {
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: tool.inputSchema
      })
    if (result.nextCursor === undefined) return names
    if (seenCursors.has(result.nextCursor)) break
    seenCursors.add(result.nextCursor)
    cursor = result.nextCursor
  }
  throw unavailable('tool_pagination_incomplete')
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
  let toolNames: ReadonlyMap<string, ToolDescriptor>
  try {
    toolNames = await listTools(client)
  } catch (error) {
    await client.close().catch(() => undefined)
    throw connectError(error)
  }
  if (!toolNames.has('workspace_call') || !toolNames.has('workspace_inspect')) {
    await client.close().catch(() => undefined)
    throw unavailable('tool_missing')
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

function collectImages(raw: RawToolResult, options: Psd2LiveCallOptions) {
  if (!options.onImage || !Array.isArray(raw.content)) return
  for (const image of raw.content) {
    if (!isRecord(image) || image['type'] !== 'image') continue
    const data = image['data']
    if (
      image['mimeType'] !== 'image/png' ||
      typeof data !== 'string' ||
      data.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3)
    ) {
      throw failed('protocol', 'invalid_image')
    }
    const bytes = Buffer.from(data, 'base64')
    if (bytes.length > MAX_IMAGE_BYTES || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
      throw failed('protocol', 'invalid_image')
    }
    options.onImage(bytes)
  }
}
