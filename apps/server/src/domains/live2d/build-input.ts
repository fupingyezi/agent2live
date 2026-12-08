export interface BinderBuildInput {
  live2dProjectVersionId: string
  sourceArtVersionId: string
  preparationDocumentHash: string
  layerContentHash: string
  rigContentHash: string
  bindingReadyPsdAssetId: string | null
  canvasTransform: Record<string, unknown>
  binderVersion: string
  jobId: string
}

/** 冻结与重算共享同一清单，字段增删只需修改这里。 */
export function binderBuildInputManifest(input: BinderBuildInput): Record<string, unknown> {
  return {
    schemaVersion: 'live2d-build-input/1',
    sourceKind: 'binder',
    live2dProjectVersionId: input.live2dProjectVersionId,
    sourceArtVersionId: input.sourceArtVersionId,
    preparationDocumentHash: input.preparationDocumentHash,
    layerContentHash: input.layerContentHash,
    rigContentHash: input.rigContentHash,
    bindingReadyPsdAssetId: input.bindingReadyPsdAssetId,
    canvasTransform: input.canvasTransform,
    binderVersion: input.binderVersion,
    jobId: input.jobId
  }
}
