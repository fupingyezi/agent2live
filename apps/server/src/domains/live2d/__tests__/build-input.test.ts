import { describe, expect, it } from 'vitest'
import { binderBuildInputManifest } from '../build-input'

describe('binderBuildInputManifest', () => {
  it('is the single normalized field list frozen and rechecked for binder builds', () => {
    expect(
      binderBuildInputManifest({
        live2dProjectVersionId: 'version-1',
        sourceArtVersionId: 'art-1',
        preparationDocumentHash: 'a'.repeat(64),
        layerContentHash: 'b'.repeat(64),
        rigContentHash: 'c'.repeat(64),
        bindingReadyPsdAssetId: 'psd-1',
        canvasTransform: { x: 1, y: 2 },
        binderVersion: '1.0.0',
        jobId: 'job-1'
      })
    ).toEqual({
      schemaVersion: 'live2d-build-input/1',
      sourceKind: 'binder',
      live2dProjectVersionId: 'version-1',
      sourceArtVersionId: 'art-1',
      preparationDocumentHash: 'a'.repeat(64),
      layerContentHash: 'b'.repeat(64),
      rigContentHash: 'c'.repeat(64),
      bindingReadyPsdAssetId: 'psd-1',
      canvasTransform: { x: 1, y: 2 },
      binderVersion: '1.0.0',
      jobId: 'job-1'
    })
  })
})
