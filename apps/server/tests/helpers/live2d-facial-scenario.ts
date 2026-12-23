import {
  live2dLayerDocumentStateSchema,
  targetRequirementsSchema,
  type BoardReferenceAsset,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DLayerStateDefinition,
  type TargetRequirements
} from '@agent2live/contracts'
import type { RequestIds } from '../../src/platform/services/request-ids'
import type { TestApp } from './app'
import {
  FACIAL_FIXTURE_FACE_HOLE,
  FACIAL_FIXTURE_HEIGHT,
  FACIAL_FIXTURE_WIDTH,
  FACIAL_FIXTURE_SAMPLE_POINTS,
  facialFixtureLayerPng,
  facialFixtureLayers,
  type FacialFixtureVariant
} from './live2d-psd-fixture'
import { seedLive2DM0, type Live2DM0Seed } from './seed-live2d-m0'

const IDS: RequestIds = { requestId: 'facial-fixture', traceId: 'facial-fixture' }

export interface FacialFixture {
  seed: Live2DM0Seed
  documentId: string
  document: ReturnType<TestApp['services']['live2dDocuments']['get']>
  state: Live2DLayerDocumentState
  layerAssetIds: Record<string, string>
  samplePoints: Readonly<Record<string, readonly [number, number]>>
}

export interface SeedFacialFixtureOptions {
  variant?: FacialFixtureVariant
  layerStates?: Live2DLayerStateDefinition[]
}

/** 把确定性小画布图层上传为资产并写入图层文档，供显隐、叠放与预览测试复用。 */
export async function seedFacialFixture(
  ctx: TestApp,
  options: SeedFacialFixtureOptions = {}
): Promise<FacialFixture> {
  const variant = options.variant ?? 'default'
  const seed = await seedLive2DM0(ctx)
  const specs = facialFixtureLayers(variant)
  const layerAssetIds: Record<string, string> = {}
  const items: Live2DLayerDocumentItem[] = []
  for (const spec of specs) {
    const bytes = await facialFixtureLayerPng(
      spec,
      variant === 'hole_face' && spec.id === 'face' ? { hole: FACIAL_FIXTURE_FACE_HOLE } : {}
    )
    const ingested = await ctx.services.assets.ingestGenerated({
      bytes,
      mimeType: 'image/png',
      sourceRef: 'live2d-psd-import',
      modelRef: 'live2d-psd-import@fixture',
      minimumDimension: 1,
      requestId: IDS.requestId,
      traceId: IDS.traceId
    })
    layerAssetIds[spec.id] = ingested.asset.id
    items.push({
      id: spec.id,
      name: spec.name,
      role: spec.role,
      bbox: [spec.bbox[0], spec.bbox[1], spec.bbox[2], spec.bbox[3]],
      visible: spec.visible,
      opacity: spec.opacity,
      blendMode: spec.blendMode,
      previewAssetId: ingested.asset.id,
      pixelAssetId: ingested.asset.id,
      locked: spec.locked
    })
  }
  const faceAssetId = layerAssetIds['face']!
  const state = live2dLayerDocumentStateSchema.parse({
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: FACIAL_FIXTURE_WIDTH,
    height: FACIAL_FIXTURE_HEIGHT,
    bindingReadyPsdAssetId: faceAssetId,
    previewSpace: 'layer',
    items,
    ...(options.layerStates === undefined ? {} : { layerStates: options.layerStates }),
    validation: { passed: true, blockers: [], warnings: [] }
  })
  const current = ctx.services.live2dDocuments.get(seed.documentIds.layers)
  const document = ctx.services.live2dDocuments.patch(current.id, { state }, current.rowVersion, IDS)
  return {
    seed,
    documentId: document.id,
    document,
    state,
    layerAssetIds,
    samplePoints: FACIAL_FIXTURE_SAMPLE_POINTS
  }
}

/** 准备文档只更新目标与冻结参考，其余状态原样保留。 */
export async function setFacialPreparation(
  ctx: TestApp,
  fixture: FacialFixture,
  input: { target?: Partial<TargetRequirements>; references?: BoardReferenceAsset[] }
): Promise<ReturnType<TestApp['services']['live2dDocuments']['get']>> {
  const preparation = ctx.services.live2dDocuments.get(fixture.seed.documentIds.preparation)
  const currentTarget = targetRequirementsSchema.safeParse(preparation.state.target)
  const target = targetRequirementsSchema.parse({
    schemaVersion: 'live2d-target-requirements/1',
    bodyRange: 'bust',
    requireHands: false,
    requireFeet: false,
    expressions: [],
    mouthShapes: 'basic',
    motionRange: 'medium',
    background: 'transparent',
    ...(currentTarget.success ? currentTarget.data : {}),
    ...input.target
  })
  return ctx.services.live2dDocuments.patch(
    preparation.id,
    {
      state: {
        ...preparation.state,
        target,
        ...(input.references === undefined ? {} : { boardReferenceAssets: input.references })
      }
    },
    preparation.rowVersion,
    IDS
  )
}
