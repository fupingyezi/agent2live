import { z } from 'zod'
import { AgentRuntimeError, type ArtifactStore } from '../contracts'
import { defineTool, type ToolContext, type ToolHandle } from './definition'

/** 单次读取的字节上限：更大的对象只能经摘要引用，不能整块进入模型上下文。 */
const MAX_ARTIFACT_BYTES = 262_144

const ARTIFACT_ID = /^[0-9a-f]{64}$/

const artifactReadInputSchema = z
  .object({
    artifactId: z.string().regex(ARTIFACT_ID)
  })
  .strict()

const artifactReadOutputSchema = z
  .object({
    mediaType: z.string(),
    text: z.string()
  })
  .strict()

type ArtifactReadInput = z.infer<typeof artifactReadInputSchema>

type ArtifactReadOutput = z.infer<typeof artifactReadOutputSchema>

const utf8Encoder = new TextEncoder()

function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

/**
 * 只有可解码为 UTF-8 文本的媒体类型才允许进入模型上下文；
 * 图片、音频等二进制对象必须走专门的媒体解析，而不是把字节当字符串。
 */
function isTextMediaType(mediaType: string): boolean {
  const normalized = mediaType.split(';', 1)[0]!.trim().toLowerCase()
  if (normalized.startsWith('text/')) return true
  if (normalized === 'application/json' || normalized.endsWith('+json')) return true
  if (normalized === 'application/xml' || normalized.endsWith('+xml')) return true
  if (normalized === 'application/yaml' || normalized === 'application/x-yaml') return true
  if (normalized === 'application/javascript' || normalized === 'application/typescript') return true
  return false
}

/**
 * 读取内容寻址 artifact 的文本内容。内容 hash 不是访问凭证；
 * 存储层按当前 ToolContext.runId 校验读取授权，未授权对象与不存在对象同样返回空。
 */
export function createArtifactReadTool(artifacts: ArtifactStore): ToolHandle {
  return defineTool(
    {
      id: 'artifact.read',
      version: '1.0.0',
      description: '按 artifactId 读取 staging/证据产物的文本内容；超过上限或二进制类型会被拒绝。',
      inputSchema: artifactReadInputSchema,
      outputSchema: artifactReadOutputSchema,
      parametersJson: {
        type: 'object',
        properties: {
          artifactId: { type: 'string', description: 'artifact 的 sha256 内容 id' }
        },
        required: ['artifactId'],
        additionalProperties: false
      },
      sideEffect: 'read',
      approval: 'never',
      proof: 'none',
      timeoutMs: 5000,
      maxOutputBytes: MAX_ARTIFACT_BYTES,
      concurrency: 'safe'
    },
    async (input: ArtifactReadInput, context: ToolContext): Promise<ArtifactReadOutput> => {
      const artifact = await artifacts.get(input.artifactId, context.runId)
      if (artifact === null) {
        throw new AgentRuntimeError('TOOL_NOT_FOUND', { artifactId: input.artifactId })
      }
      if (artifact.bytes.byteLength > MAX_ARTIFACT_BYTES) {
        throw new AgentRuntimeError('TOOL_OUTPUT_INVALID', {
          reason: 'artifact_too_large',
          bytes: artifact.bytes.byteLength
        })
      }
      if (!isTextMediaType(artifact.mediaType)) {
        throw new AgentRuntimeError('TOOL_OUTPUT_INVALID', {
          reason: 'artifact_not_text',
          mediaType: artifact.mediaType
        })
      }
      let text: string
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(artifact.bytes)
      } catch {
        throw new AgentRuntimeError('TOOL_OUTPUT_INVALID', {
          reason: 'artifact_not_utf8',
          mediaType: artifact.mediaType
        })
      }
      const output = { mediaType: artifact.mediaType, text }
      // 模型看到的是 JSON 信封；转义会放大正文，必须按信封字节数而不是原始字节数收敛。
      if (utf8Bytes(JSON.stringify(output)) > MAX_ARTIFACT_BYTES) {
        throw new AgentRuntimeError('TOOL_OUTPUT_INVALID', {
          reason: 'artifact_envelope_too_large',
          bytes: artifact.bytes.byteLength
        })
      }
      return output
    }
  )
}
