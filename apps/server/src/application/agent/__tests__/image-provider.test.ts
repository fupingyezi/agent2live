import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { ProviderError, type ImageProvider } from '@agent2live/providers'
import { generateValidatedImages } from '../image-provider'

describe('generateValidatedImages', () => {
  it('rejects a provider image whose declared digest does not match its bytes', async () => {
    const provider: ImageProvider = {
      kind: 'image',
      async generate() {
        return {
          model: 'mock-image',
          providerRequestId: null,
          images: [
            {
              data: Buffer.from('image-bytes'),
              mimeType: 'image/png',
              sha256: 'f'.repeat(64),
              width: 512,
              height: 768
            }
          ]
        }
      }
    }

    await expect(
      generateValidatedImages({
        provider,
        request: { prompt: 'character', size: '512x768' },
        context: { requestId: 'test-image' }
      })
    ).rejects.toBeInstanceOf(ProviderError)
  })

  it('returns images whose declared digest matches their bytes', async () => {
    const data = Buffer.from('valid-image')
    const sha256 = createHash('sha256').update(data).digest('hex')
    const result = await generateValidatedImages({
      provider: {
        kind: 'image',
        async generate() {
          return {
            model: 'mock-image',
            providerRequestId: null,
            images: [{ data, mimeType: 'image/png', sha256, width: 512, height: 768 }]
          }
        }
      },
      request: { prompt: 'character', size: '512x768' },
      context: { requestId: 'test-image' }
    })

    expect(result.images[0]?.sha256).toBe(sha256)
  })
})
