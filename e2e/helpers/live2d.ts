import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { writePsdBuffer, type Layer } from 'ag-psd'
import type {
  Live2DDocumentDto,
  Live2DEditRunDto,
  Live2DProjectDto,
  Live2DProjectVersionDto,
  Live2DStage,
  ModelBuildDto
} from '../../packages/contracts/src/live2d/live2d'
import type {
  Live2DAuditDto,
  TargetRequirements
} from '../../packages/contracts/src/live2d/live2d-preparation'
import { createLive2DRigDocumentState } from '../../packages/contracts/src/live2d/live2d-rig'
import type { AgentRunDto } from '../../packages/contracts/src/agent/agent'
import { ApiClient, uniqueKey } from './api'
import { goldenPromptState, makePng } from './seed'

export interface Live2DChainSeed {
  characterId: string
  artProjectId: string
  live2dProjectId: string
  firstVersionId: string
  secondArtVersionId: string
  chatProviderId: string
  imageProviderId: string
  planHash: string
  boardAssetId: string
}

export interface SeedLive2DChainOptions {
  /** 来源立绘字节；准备页的审计状态由它决定，缺省使用固定 mock 立绘。 */
  sourceArtPng?: Uint8Array
}

export interface PreparationPlanStartDto {
  agentRunId: string | null
  planHash: string
}

export interface AuditStartDto {
  auditId: string
  agentRunId: string
}

export interface ReadyArtRunsStartDto {
  items: Array<{ candidateIndex: number; agentRunId: string; editRunId: string | null }>
}

export interface RunEventDto {
  seq: number
  kind: string
  payload: Record<string, unknown>
}

/** 审计与规划共用的默认目标；必须与准备页 seed 的默认目标一致。 */
export const LIVE2D_TEST_TARGET: TargetRequirements = {
  schemaVersion: 'live2d-target-requirements/1',
  bodyRange: 'full_body',
  requireHands: true,
  requireFeet: true,
  expressions: [],
  mouthShapes: 'basic',
  motionRange: 'medium',
  background: 'transparent'
}

export async function seedLive2DChain(
  api: ApiClient,
  options: SeedLive2DChainOptions = {}
): Promise<Live2DChainSeed> {
  const character = await api.createCharacter('凛·集成', '银白长发 蓝色眼睛 全身立绘')
  const artProject = await api.createProject(character.id, '集成链造型')
  const promptInput = await api.uploadPromptInput(artProject.id, await makePng(320, 480), {
    filename: 'identity.png'
  })
  const state = goldenPromptState(promptInput.submission.materials[0]!.assetId)
  const draft = await api.savePromptDraft(
    artProject.id,
    promptInput.draft.id,
    state,
    promptInput.draft.rowVersion
  )
  const committed = await api.commitPromptDraft(artProject.id, draft.id, draft.rowVersion)

  const firstAsset = await api.uploadAsset(
    options.sourceArtPng ?? (await makePng(512, 896, '#8fb8e8')),
    'image/png',
    'art-v1.png'
  )
  const beforeFirst = await api.getProject(artProject.id)
  const firstArt = await api.createManualArtVersion({
    projectId: artProject.id,
    assetId: firstAsset.id,
    promptVersionId: committed.version.id,
    expectedProjectRowVersion: beforeFirst.rowVersion
  })
  if (firstArt.artVersion.versionNumber !== 1) {
    throw new Error('seed expected the first manual art version to be version 1')
  }

  const project = await api.json<Live2DProjectDto>(
    'POST',
    `/api/v1/art-projects/${encodeURIComponent(artProject.id)}/live2d-projects`,
    {
      headers: { 'idempotency-key': uniqueKey('live2d-project') },
      body: { title: '集成链 Live2D' }
    }
  )
  const live2dProject = project.body
  const firstVersionId = live2dProject.activeVersionId
  if (firstVersionId === null) throw new Error('seed Live2D project has no first version')

  const documents = await listDocuments(api, firstVersionId)
  const preparation = documents.find((document) => document.kind === 'preparation')
  if (preparation === undefined) throw new Error('seed Live2D version has no preparation document')
  const plan = await api.json<PreparationPlanStartDto>(
    'POST',
    `/api/v1/live2d-documents/${encodeURIComponent(preparation.id)}/preparation-plan-runs`,
    {
      headers: { 'idempotency-key': uniqueKey('live2d-plan') },
      body: {
        target: LIVE2D_TEST_TARGET,
        identityAnchors: ['保持来源立绘的脸型、发型和服装配色']
      }
    }
  )
  const refreshedDocuments = await listDocuments(api, firstVersionId)
  const refreshedPreparation = refreshedDocuments.find((document) => document.kind === 'preparation')
  if (refreshedPreparation === undefined) throw new Error('seed preparation document disappeared')
  const board = await api.uploadAsset(await makePng(320, 320, '#c9d8f0'), 'image/png', 'character-board.png')
  await patchDocument(api, refreshedPreparation.id, refreshedPreparation.rowVersion, {
    ...refreshedPreparation.state,
    characterReferenceBoardAssetId: board.id
  })
  const afterBoard = await listDocuments(api, firstVersionId)
  const rigDocument = afterBoard.find((document) => document.kind === 'rig')
  if (rigDocument === undefined) throw new Error('seed Live2D version has no rig document')
  // 新版本的绑定文档从规范空状态开始，用户才能在绑定页编辑参数与部件。
  await patchDocument(
    api,
    rigDocument.id,
    rigDocument.rowVersion,
    createLive2DRigDocumentState() as unknown as Record<string, unknown>
  )

  const secondAsset = await api.uploadAsset(await makePng(512, 896, '#e8b88f'), 'image/png', 'art-v2.png')
  const beforeSecond = await api.getProject(artProject.id)
  const secondArt = await api.createManualArtVersion({
    projectId: artProject.id,
    assetId: secondAsset.id,
    promptVersionId: committed.version.id,
    expectedProjectRowVersion: beforeSecond.rowVersion
  })
  if (secondArt.artVersion.versionNumber !== 2) {
    throw new Error('seed expected the second manual art version to be version 2')
  }

  const chatProvider = await api.createMockChatProvider('集成 Mock 视觉')
  const imageProvider = await api.createMockImageProvider('集成 Mock 生图')

  return {
    characterId: character.id,
    artProjectId: artProject.id,
    live2dProjectId: live2dProject.id,
    firstVersionId,
    secondArtVersionId: secondArt.artVersion.id,
    chatProviderId: chatProvider.id,
    imageProviderId: imageProvider.id,
    planHash: plan.body.planHash,
    boardAssetId: board.id
  }
}

export interface FixedPsd {
  bytes: Buffer
  bytesSha256: string
}

const PSD_WIDTH = 512

const PSD_HEIGHT = 768

type Rgba = readonly [number, number, number, number]

function solid(width: number, height: number, color: Rgba): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let index = 0; index < data.length; index += 4) {
    data[index] = color[0]
    data[index + 1] = color[1]
    data[index + 2] = color[2]
    data[index + 3] = color[3]
  }
  return data
}

function raster(name: string, box: readonly [number, number, number, number], color: Rgba): Layer {
  const [left, top, width, height] = box
  return {
    name,
    left,
    top,
    right: left + width,
    bottom: top + height,
    imageData: { width, height, data: solid(width, height, color) }
  }
}

/**
 * 固定 PSD：五个可直接采用的分层，角色名覆盖 body/face/eyes/mouth 必需角色，
 * body 层铺满画布，让魔棒点击任意位置都能在底层建立选区。
 */
export function buildLive2DTestPsd(): FixedPsd {
  const children: Layer[] = [
    raster('mouth', [220, 300, 72, 40], [190, 94, 88, 255]),
    raster('eyes', [140, 220, 232, 50], [40, 72, 110, 255]),
    raster('hair', [60, 40, 392, 420], [70, 48, 36, 255]),
    raster('face', [96, 64, 320, 300], [242, 205, 180, 255]),
    raster('body', [0, 0, PSD_WIDTH, PSD_HEIGHT], [28, 86, 104, 255])
  ]
  const bytes = writePsdBuffer({ width: PSD_WIDTH, height: PSD_HEIGHT, children }, { noBackground: true })
  return {
    bytes,
    bytesSha256: createHash('sha256').update(bytes).digest('hex')
  }
}

interface ZipEntry {
  path: string
  bytes: Buffer
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)) >>> 0
  return (crc ^ 0xffffffff) >>> 0
}

function fixedDosDate(): { date: number; time: number } {
  return { date: (0 << 9) | (1 << 5) | 1, time: 0 }
}

/**
 * store-only ZIP：固定时间戳与排序让同一文件族得到相同字节。
 * 读取方仍是信任边界，恶意路径由服务端解压前拒绝。
 */
export function buildStoreZip(entries: readonly ZipEntry[]): Buffer {
  const sorted = [...entries].sort((left, right) => (left.path < right.path ? -1 : 1))
  const { date, time } = fixedDosDate()
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of sorted) {
    const name = Buffer.from(entry.path, 'utf8')
    const crc = crc32(entry.bytes)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(entry.bytes.length, 18)
    local.writeUInt32LE(entry.bytes.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, entry.bytes)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(entry.bytes.length, 20)
    central.writeUInt32LE(entry.bytes.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += local.length + name.length + entry.bytes.length
  }
  const centralBytes = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(sorted.length, 8)
  end.writeUInt16LE(sorted.length, 10)
  end.writeUInt32LE(centralBytes.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, centralBytes, end])
}

function walkFiles(root: string): string[] {
  const files: string[] = []
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : 1
    )
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) files.push(full)
    }
  }
  walk(root)
  return files
}

const STANDARD_PARAMETERS = [
  'ParamAngleX',
  'ParamAngleY',
  'ParamAngleZ',
  'ParamEyeLOpen',
  'ParamEyeROpen',
  'ParamMouthOpenY',
  'ParamBreath'
] as const

export function buildGoldenModelZip(goldenDir: string): Buffer {
  const entries = walkFiles(goldenDir).map((file) => ({
    path: relative(goldenDir, file).split(sep).join('/'),
    bytes: readFileSync(file)
  }))
  if (!entries.some((entry) => entry.path.toLowerCase().endsWith('.model3.json'))) {
    throw new Error(`AGENT2LIVE_GOLDEN_MODEL_DIR has no .model3.json: ${goldenDir}`)
  }
  return buildStoreZip(entries)
}

/** 恶意归档用一个越界路径证明服务端在解压前拒绝，而不是先落盘再清理。 */
export function buildMaliciousModelZip(): Buffer {
  return buildStoreZip([
    {
      path: 'model.model3.json',
      bytes: Buffer.from('{"Version":3}', 'utf8')
    },
    {
      path: '../escape.png',
      bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    }
  ])
}

function readGoldenModelJson(goldenDir: string): Record<string, unknown> {
  const entries = walkFiles(goldenDir).filter((file) => file.toLowerCase().endsWith('.model3.json'))
  if (entries.length !== 1) {
    throw new Error(`AGENT2LIVE_GOLDEN_MODEL_DIR must contain exactly one .model3.json: ${goldenDir}`)
  }
  return JSON.parse(readFileSync(entries[0]!, 'utf8')) as Record<string, unknown>
}

/** 模型声明的参数组决定构建校验的必需参数；黄金模型至少要声明一个组 ID。 */
export function goldenModelParameterId(goldenDir: string): string {
  const model = readGoldenModelJson(goldenDir)
  const groups = Array.isArray(model['Groups']) ? model['Groups'] : []
  for (const group of groups) {
    if (typeof group !== 'object' || group === null) continue
    const ids = (group as Record<string, unknown>)['Ids']
    if (Array.isArray(ids)) {
      const id = ids.find((value): value is string => typeof value === 'string' && value.length > 0)
      if (id !== undefined) return id
    }
  }
  return STANDARD_PARAMETERS[0]
}

export function assertGoldenModelEnvironment(): string {
  const goldenDir = process.env['AGENT2LIVE_GOLDEN_MODEL_DIR']?.trim() ?? ''
  if (goldenDir.length === 0) {
    throw new Error(
      'AGENT2LIVE_GOLDEN_MODEL_DIR is not set; point it at a Cubism model family with one .model3.json and a .moc3'
    )
  }
  const stat = statSync(goldenDir, { throwIfNoEntry: false })
  if (stat === undefined || !stat.isDirectory()) {
    throw new Error(`AGENT2LIVE_GOLDEN_MODEL_DIR does not point at a directory: ${goldenDir}`)
  }
  return goldenDir
}

export interface WaitOptions {
  label: string
  timeoutMs?: number
  intervalMs?: number
}

/** 有界轮询：超时错误带最后一次事实，避免把等待失败误报成断言失败。 */
export async function waitFor<T>(
  operation: () => Promise<T>,
  predicate: (value: T) => boolean,
  options: WaitOptions
): Promise<T> {
  const deadline = Date.now() + (options.timeoutMs ?? 60_000)
  const interval = options.intervalMs ?? 150
  let last: T | null = null
  let lastError: unknown = null
  while (Date.now() < deadline) {
    try {
      last = await operation()
      if (predicate(last)) return last
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  const detail =
    lastError instanceof Error
      ? lastError.message
      : last === null
        ? 'no value'
        : JSON.stringify(last).slice(0, 400)
  throw new Error(`${options.label} timed out after ${options.timeoutMs ?? 60_000}ms: ${detail}`)
}

export async function listVersions(api: ApiClient, projectId: string): Promise<Live2DProjectVersionDto[]> {
  return (
    await api.json<{ items: Live2DProjectVersionDto[] }>(
      'GET',
      `/api/v1/live2d-projects/${encodeURIComponent(projectId)}/versions`
    )
  ).body.items
}

export async function listDocuments(api: ApiClient, versionId: string): Promise<Live2DDocumentDto[]> {
  return (
    await api.json<{ items: Live2DDocumentDto[] }>(
      'GET',
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/documents`
    )
  ).body.items
}

export async function getDocument(api: ApiClient, documentId: string): Promise<Live2DDocumentDto> {
  return (
    await api.json<Live2DDocumentDto>('GET', `/api/v1/live2d-documents/${encodeURIComponent(documentId)}`)
  ).body
}

export async function patchDocument(
  api: ApiClient,
  documentId: string,
  rowVersion: number,
  state: Record<string, unknown>,
  operations?: unknown[]
): Promise<Live2DDocumentDto> {
  return (
    await api.json<Live2DDocumentDto>('PATCH', `/api/v1/live2d-documents/${encodeURIComponent(documentId)}`, {
      headers: { 'if-match': `"${rowVersion}"` },
      body: operations === undefined ? { state } : { state, operations }
    })
  ).body
}

export async function undoDocument(
  api: ApiClient,
  documentId: string,
  rowVersion: number
): Promise<Live2DDocumentDto> {
  return (
    await api.json<Live2DDocumentDto>(
      'POST',
      `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/undo`,
      {
        headers: { 'if-match': `"${rowVersion}"` }
      }
    )
  ).body
}

export async function redoDocument(
  api: ApiClient,
  documentId: string,
  rowVersion: number
): Promise<Live2DDocumentDto> {
  return (
    await api.json<Live2DDocumentDto>(
      'POST',
      `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/redo`,
      {
        headers: { 'if-match': `"${rowVersion}"` }
      }
    )
  ).body
}

export async function setVersionStage(
  api: ApiClient,
  versionId: string,
  stage: Live2DStage,
  rowVersion: number
): Promise<Live2DProjectVersionDto> {
  return (
    await api.json<Live2DProjectVersionDto>(
      'PATCH',
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/stage`,
      {
        headers: { 'if-match': `"${rowVersion}"` },
        body: { stage }
      }
    )
  ).body
}

export async function startAudit(
  api: ApiClient,
  versionId: string,
  input: {
    subjectAssetId: string
    target: TargetRequirements
    vision?: { connectionId: string; modelId: string; consentToken: string }
  }
): Promise<AuditStartDto> {
  return (
    await api.json<AuditStartDto>(
      'POST',
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/preparation/audits`,
      {
        headers: { 'idempotency-key': uniqueKey('live2d-audit') },
        body: input
      }
    )
  ).body
}

export async function listAudits(api: ApiClient, versionId: string): Promise<Live2DAuditDto[]> {
  return (
    await api.json<{ items: Live2DAuditDto[] }>(
      'GET',
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/preparation/audits`
    )
  ).body.items
}

export async function waitForAudit(
  api: ApiClient,
  versionId: string,
  auditId: string,
  status: Live2DAuditDto['status']
): Promise<Live2DAuditDto> {
  return waitFor(
    async () => {
      const audits = await listAudits(api, versionId)
      return audits.find((audit) => audit.id === auditId) ?? null
    },
    (audit) => audit?.status === status,
    { label: `audit ${auditId} reaching ${status}`, timeoutMs: 120_000 }
  ) as Promise<Live2DAuditDto>
}

export async function decideAudit(
  api: ApiClient,
  versionId: string,
  auditId: string,
  decision: 'acknowledge_warnings' | 'accept_risk',
  checkIds: string[],
  reason: string
): Promise<Live2DAuditDto> {
  return (
    await api.json<Live2DAuditDto>(
      'POST',
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/preparation/audits/${encodeURIComponent(auditId)}/decisions`,
      { body: { decision, checkIds, reason } }
    )
  ).body
}

export async function markPreparationReady(
  api: ApiClient,
  versionId: string,
  auditId: string,
  documentRowVersion: number
): Promise<Live2DDocumentDto> {
  return (
    await api.json<Live2DDocumentDto>(
      'POST',
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/preparation/ready`,
      {
        headers: { 'if-match': `"${documentRowVersion}"` },
        body: { auditId }
      }
    )
  ).body
}

export async function startReadyArtRuns(
  api: ApiClient,
  documentId: string,
  planHash: string,
  count: number
): Promise<ReadyArtRunsStartDto> {
  return (
    await api.json<ReadyArtRunsStartDto>(
      'POST',
      `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/ready-art-runs`,
      {
        headers: { 'idempotency-key': uniqueKey('live2d-ready-art') },
        body: { planHash, count }
      }
    )
  ).body
}

export async function listEditRuns(api: ApiClient, documentId: string): Promise<Live2DEditRunDto[]> {
  return (
    await api.json<{ items: Live2DEditRunDto[] }>(
      'GET',
      `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/edit-runs`
    )
  ).body.items
}

export async function acceptEditRun(
  api: ApiClient,
  documentId: string,
  runId: string,
  rowVersion: number
): Promise<Live2DDocumentDto> {
  return (
    await api.json<Live2DDocumentDto>(
      'POST',
      `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/edit-runs/${encodeURIComponent(runId)}/accept`,
      {
        headers: { 'if-match': `"${rowVersion}"` },
        body: {}
      }
    )
  ).body
}

export async function rejectEditRun(
  api: ApiClient,
  documentId: string,
  runId: string
): Promise<Live2DEditRunDto> {
  return (
    await api.json<Live2DEditRunDto>(
      'POST',
      `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/edit-runs/${encodeURIComponent(runId)}/reject`,
      { body: {} }
    )
  ).body
}

export async function importPsd(
  api: ApiClient,
  versionId: string,
  psd: FixedPsd
): Promise<{ agentRunId: string }> {
  return (
    await api.uploadFile<{ agentRunId: string }>(
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/layers/psd`,
      psd.bytes,
      'image/vnd.adobe.photoshop',
      'integration.psd'
    )
  ).body
}

export async function listLayerCandidates(api: ApiClient, versionId: string): Promise<Live2DEditRunDto[]> {
  return (
    await api.json<{ items: Live2DEditRunDto[] }>(
      'GET',
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/layers/candidates`
    )
  ).body.items
}

export async function startLayerAgentRun(
  api: ApiClient,
  documentId: string,
  input: {
    intent: string
    selectionMaskAssetId: string
    selectionLayerId: string
    targetLayerIds: string[]
    expectedDocumentRowVersion: number
  }
): Promise<{ agentRunId: string }> {
  return (
    await api.json<{ agentRunId: string }>(
      'POST',
      `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/layer-agent-runs`,
      {
        headers: { 'idempotency-key': uniqueKey('live2d-layer-agent') },
        body: input
      }
    )
  ).body
}

export async function listLayerAgentRuns(api: ApiClient, documentId: string): Promise<Live2DEditRunDto[]> {
  return (
    await api.json<{ items: Live2DEditRunDto[] }>(
      'GET',
      `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/layer-agent-runs`
    )
  ).body.items
}

export async function startRigAgentRun(
  api: ApiClient,
  documentId: string,
  input: { intent: string; targetPartIds: string[]; expectedDocumentRowVersion: number }
): Promise<{ agentRunId: string }> {
  return (
    await api.json<{ agentRunId: string }>(
      'POST',
      `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/rig-agent-runs`,
      {
        headers: { 'idempotency-key': uniqueKey('live2d-rig-agent') },
        body: input
      }
    )
  ).body
}

export async function listRigAgentRuns(api: ApiClient, documentId: string): Promise<Live2DEditRunDto[]> {
  return (
    await api.json<{ items: Live2DEditRunDto[] }>(
      'GET',
      `/api/v1/live2d-documents/${encodeURIComponent(documentId)}/rig-agent-runs`
    )
  ).body.items
}

export async function startModelBuild(
  api: ApiClient,
  versionId: string,
  input: { bindingReadyPsdAssetId: string; canvasTransform: Record<string, unknown> }
): Promise<{ buildId: string; jobId: string }> {
  return (
    await api.json<{ buildId: string; jobId: string }>(
      'POST',
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/builds`,
      {
        headers: { 'idempotency-key': uniqueKey('live2d-build') },
        body: input
      }
    )
  ).body
}

export async function listBuilds(api: ApiClient, versionId: string): Promise<ModelBuildDto[]> {
  return (
    await api.json<{ items: ModelBuildDto[] }>(
      'GET',
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/builds`
    )
  ).body.items
}

export async function waitForBuild(
  api: ApiClient,
  versionId: string,
  buildId: string,
  status: ModelBuildDto['status']
): Promise<ModelBuildDto> {
  return waitFor(
    async () => {
      const builds = await listBuilds(api, versionId)
      return builds.find((build) => build.id === buildId) ?? null
    },
    (build) => build?.status === status,
    { label: `build ${buildId} reaching ${status}`, timeoutMs: 180_000 }
  ) as Promise<ModelBuildDto>
}

export async function recordStageValidation(
  api: ApiClient,
  buildId: string,
  rowVersion: number,
  input: Record<string, unknown>
): Promise<ModelBuildDto> {
  return (
    await api.json<ModelBuildDto>(
      'POST',
      `/api/v1/model-builds/${encodeURIComponent(buildId)}/stage-validation`,
      {
        headers: { 'if-match': `"${rowVersion}"` },
        body: input
      }
    )
  ).body
}

export async function requestHandoffReady(
  api: ApiClient,
  versionId: string,
  buildId: string,
  rowVersion: number
): Promise<Live2DProjectVersionDto> {
  return (
    await api.json<Live2DProjectVersionDto>(
      'POST',
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/handoff-ready`,
      {
        headers: { 'if-match': `"${rowVersion}"` },
        body: { buildId }
      }
    )
  ).body
}

export async function importModelZip(
  api: ApiClient,
  versionId: string,
  bytes: Uint8Array
): Promise<{ buildId: string; artifactId: string; jobId: string }> {
  return (
    await api.uploadFile<{ buildId: string; artifactId: string; jobId: string }>(
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/model-imports`,
      bytes,
      'application/zip',
      'model.zip',
      { 'idempotency-key': uniqueKey('live2d-import') }
    )
  ).body
}

export async function getAgentRun(api: ApiClient, runId: string): Promise<AgentRunDto> {
  return (await api.json<AgentRunDto>('GET', `/api/v1/agent-runs/${encodeURIComponent(runId)}`)).body
}

export async function waitForAgentRun(
  api: ApiClient,
  runId: string,
  statuses: readonly string[]
): Promise<AgentRunDto> {
  return waitFor(
    () => getAgentRun(api, runId),
    (run) => statuses.includes(run.status),
    { label: `agent run ${runId} reaching ${statuses.join('/')}`, timeoutMs: 120_000 }
  )
}

export interface Live2DLayerRunSummaryDto {
  id: string
  definitionId: string
  status: string
  createdAt: string
  finishedAt: string | null
  errorCode: string | null
}

export async function listLayerRuns(api: ApiClient, versionId: string): Promise<Live2DLayerRunSummaryDto[]> {
  return (
    await api.json<{ items: Live2DLayerRunSummaryDto[] }>(
      'GET',
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/layers/runs`
    )
  ).body.items
}

/** See-through 运行只冻结来源与授权；失败表现由共享 Harness 的运行终态提供。 */
export async function startSeeThroughRun(
  api: ApiClient,
  versionId: string,
  input: { providerMode: 'private_worker' | 'hf_space'; consentHash?: string }
): Promise<{ agentRunId: string }> {
  return (
    await api.json<{ agentRunId: string }>(
      'POST',
      `/api/v1/live2d-project-versions/${encodeURIComponent(versionId)}/layers/see-through-runs`,
      {
        headers: { 'idempotency-key': uniqueKey('live2d-see-through') },
        body: input
      }
    )
  ).body
}

export interface PendingApprovalDto {
  id: string
  runId: string
  toolId: string
  status: string
  requiresProof: boolean
}

export async function pendingApproval(api: ApiClient, runId: string): Promise<PendingApprovalDto | null> {
  return (
    await api.json<PendingApprovalDto | null>(
      'GET',
      `/api/v1/agent-runs/${encodeURIComponent(runId)}/approvals/pending`
    )
  ).body
}

export async function approvePendingTool(
  api: ApiClient,
  runId: string
): Promise<{ approval: PendingApprovalDto; proofId: string | null }> {
  const outcome = await waitFor(
    async () => ({
      approval: await pendingApproval(api, runId),
      run: await getAgentRun(api, runId)
    }),
    (value) =>
      value.approval !== null ||
      ['completed', 'failed', 'cancelled', 'unknown_outcome'].includes(value.run.status),
    {
      label: `pending approval for agent run ${runId}`,
      timeoutMs: 60_000
    }
  )
  if (outcome.approval === null) {
    throw new Error(
      `agent run ${runId} reached ${outcome.run.status} (${outcome.run.errorCode ?? 'no error code'}) without an approval`
    )
  }
  const approval: PendingApprovalDto = outcome.approval
  const proof = await api.json<{ proofId: string | null }>(
    'POST',
    `/api/v1/agent-approvals/${encodeURIComponent(approval.id)}/decide`,
    { body: { decision: 'approved' } }
  )
  return { approval, proofId: proof.body.proofId }
}

/** SSE 读取到终态帧为止；持久事件按 seq 去重，调用方只断言事实。 */
export async function readAgentEvents(
  api: ApiClient,
  runId: string,
  timeoutMs = 30_000
): Promise<RunEventDto[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await api.fetchWithAuth(
      `/api/v1/agent-runs/${encodeURIComponent(runId)}/events?after=0`,
      { signal: controller.signal }
    )
    if (!response.ok) {
      throw new Error(`agent events request failed: ${response.status}`)
    }
    const text = await response.text()
    const events: RunEventDto[] = []
    const seen = new Set<number>()
    for (const line of text.split('\n')) {
      if (!line.startsWith('data: ')) continue
      const payload = JSON.parse(line.slice('data: '.length)) as Record<string, unknown>
      if (typeof payload['seq'] !== 'number' || typeof payload['kind'] !== 'string') continue
      const seq = payload['seq']
      if (seen.has(seq)) continue
      seen.add(seq)
      const body = payload['payload']
      events.push({
        seq,
        kind: payload['kind'],
        payload:
          typeof body === 'object' && body !== null && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : {}
      })
    }
    return events.sort((left, right) => left.seq - right.seq)
  } finally {
    clearTimeout(timer)
  }
}

export function toolNamesFromEvents(events: readonly RunEventDto[]): string[] {
  const names: string[] = []
  for (const event of events) {
    if (event.kind !== 'tool.call.requested') continue
    const call = event.payload['call']
    if (typeof call !== 'object' || call === null) continue
    const name = (call as Record<string, unknown>)['name']
    if (typeof name === 'string') names.push(name)
  }
  return names
}

export function assertDocument(document: Live2DDocumentDto | undefined, kind: string): Live2DDocumentDto {
  if (document === undefined) throw new Error(`Live2D version is missing the ${kind} document`)
  return document
}
