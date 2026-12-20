import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute, sep } from 'node:path'
import { live2dRigDocumentStateSchema } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { Psd2LiveRigPreviewDeps } from './preview-adapter'
import { connectPsd2Live, type Psd2LiveClient } from './psd2live-client'
import type { BinderWorkerLease } from './worker-manager'
import { RigWorkspace } from './project-workspace'
import { viewOf } from './agent-definitions'

export async function openWorkspace(deps: Psd2LiveRigPreviewDeps, signal: AbortSignal) {
  await mkdir(deps.workRoot, { recursive: true, mode: 0o700 })
  const dir = await mkdtemp(join(deps.workRoot, 'rig-'))
  let lease: BinderWorkerLease | undefined
  let client: Psd2LiveClient | undefined
  const close = async () => {
    await client?.close().catch(() => undefined)
    await lease?.release().catch(() => undefined)
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
  try {
    lease = await deps.workers.ensure({ workDir: dir, isolated: true, signal })
    client = deps.connect
      ? await deps.connect(lease)
      : await connectPsd2Live({ url: lease.url, token: lease.token })
    return { dir, client, close }
  } catch (error) {
    await close()
    throw error
  }
}

type Session = Awaited<ReturnType<typeof openWorkspace>>
interface CallOptions {
  runId?: string
  snapshot?: unknown
  signal: AbortSignal
  timeoutMs: number
}

function workspaceArgument(dir: string, value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((item) => workspaceArgument(dir, item, key))
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([name, child]) => [name, workspaceArgument(dir, child, name)])
    )
  if (typeof value !== 'string' || !/(^|_)(paths?|directory)$/.test(key)) return value
  const path = resolve(dir, value)
  const local = relative(dir, path)
  if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep))
    throw new AppError('REQUEST_INVALID', { reason: 'workspace_path_required' })
  return path
}

// Discovery needs no user project. A run opens its own frozen document once;
// individual tool timeouts must not become the lifetime of the worker.
export class Psd2LiveSessions {
  private readonly sessions = new Map<string, Promise<Session & { sha256: string; initialState: string }>>()
  constructor(private readonly deps: Psd2LiveRigPreviewDeps) {}

  async listTools() {
    const session = await openWorkspace(this.deps, AbortSignal.timeout(35000))
    try {
      if (!session.client.listTools)
        throw new AppError('LIVE2D_BINDER_UNAVAILABLE', { reason: 'discovery_unavailable' })
      return session.client.listTools()
    } finally {
      await session.close()
    }
  }

  private async start(sha256: string, signal: AbortSignal) {
    const session = await openWorkspace(this.deps, new AbortController().signal)
    try {
      const workspace = new RigWorkspace(session.client, session.dir, signal)
      await workspace.load(this.deps.blobs.openRead(sha256), true)
      const { state: initialState } = await session.client.inspectWorkspace({ signal })
      return { ...session, sha256, initialState }
    } catch (error) {
      await session.close()
      throw error
    }
  }

  async workspace(runId: string, sha256: string, signal: AbortSignal) {
    const session = await this.sessions.get(runId)
    if (!session || session.sha256 !== sha256)
      throw new AppError('REQUEST_INVALID', { reason: 'workspace_missing' })
    const current = await session.client.inspectWorkspace({ signal })
    if (current.state === session.initialState)
      throw new AppError('REQUEST_INVALID', { reason: 'workspace_unchanged' })
    return { workspace: new RigWorkspace(session.client, session.dir, signal), revision: current.state }
  }

  async callTool(name: string, args: Record<string, unknown>, options: CallOptions) {
    const { runId, signal, timeoutMs } = options
    const view = viewOf(options.snapshot)
    const state = live2dRigDocumentStateSchema.safeParse(view.rigState)
    if (!runId || !state.success || !state.data.psd2live || state.data.needsRebind)
      throw new AppError('REQUEST_INVALID', { reason: 'binding_required' })
    const { sha256 } = state.data.psd2live
    let pending = this.sessions.get(runId)
    if (!pending) {
      pending = this.start(sha256, signal)
      this.sessions.set(runId, pending)
      void pending.catch(() => {
        if (this.sessions.get(runId) === pending) this.sessions.delete(runId)
      })
    }
    const { client, dir, sha256: base } = await pending
    if (base !== sha256 || !client.invokeDiscovered)
      throw new AppError('REQUEST_INVALID', { reason: 'wrong_workspace' })
    const images: Buffer[] = []
    const request = workspaceArgument(dir, args) as Record<string, unknown>
    const result = await client.invokeDiscovered(name, request, {
      signal,
      timeoutMs,
      onImage: (bytes) => images.push(bytes)
    })
    const ingest = async (bytes: Buffer) => {
      const { asset } = await this.deps.assets.ingestGenerated({
        bytes,
        mimeType: 'image/png',
        sourceRef: 'psd2live:' + runId,
        modelRef: 'psd2live@' + client.serverInfo().version
      })
      return { assetId: asset.id, mimeType: 'image/png' as const }
    }
    return { ...result, images: await Promise.all(images.map(ingest)) }
  }

  async release(runId: string) {
    const pending = this.sessions.get(runId)
    this.sessions.delete(runId)
    await pending?.then(
      (session) => session.close(),
      () => undefined
    )
  }
  async close() {
    await Promise.all([...this.sessions.keys()].map((id) => this.release(id)))
  }
}
