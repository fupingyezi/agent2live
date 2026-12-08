import { sha256Hex } from '@agent2live/contracts'
import {
  ProviderError,
  type ImageProvider,
  type ImageRequest,
  type ImageResult,
  type ProviderRequestContext
} from '@agent2live/providers'

/** Provider 自报摘要不能作为信任边界；所有图片入口在落库前重新计算字节摘要。 */
export async function generateValidatedImages(input: {
  provider: ImageProvider
  request: ImageRequest
  context: ProviderRequestContext
}): Promise<ImageResult> {
  const result = await input.provider.generate(input.request, input.context)
  for (const image of result.images) {
    if (sha256Hex(image.data) !== image.sha256) {
      throw new ProviderError('PROVIDER_INVALID_RESPONSE', 'provider image sha256 does not match its bytes')
    }
  }
  return result
}
