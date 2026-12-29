import { z } from 'zod'

/** 沙箱脚本的单次墙钟上限；工具声明与宿主管理器必须共用同一个值。 */
export const SANDBOX_TIMEOUT_MS = 150_000

export interface SandboxAvailability {
  available: boolean
  backend: string
  profileVersion: string
  runtimeVersion?: string
  reason?: string
}

export interface SandboxScriptInput {
  language: 'typescript' | 'javascript'
  source: string
}

export type SandboxInputFile =
  | { assetId: string; name: string }
  | { rootId: string; path: string; name: string }

export interface SandboxRunInput {
  runId: string
  toolCallId?: string
  timeoutMs: number
  script: SandboxScriptInput
  inputs: SandboxInputFile[]
  signal: AbortSignal
}

export const SANDBOX_OUTPUT_NAME = /^[A-Za-z0-9._-]{1,64}$/

/** 单次运行允许的产物文件数；manifest、证据与磁盘树检查共用同一上限。 */
export const SANDBOX_MAX_OUTPUT_FILES = 8

/** 单个产物文件的上限，与资产入库的单图上限一致。 */
export const SANDBOX_MAX_OUTPUT_FILE_BYTES = 20 * 1024 * 1024

/** output 与 evidence 两棵树的合计字节上限；证据同样由脚本可写，必须计入。 */
export const SANDBOX_MAX_TOTAL_BYTES = 32 * 1024 * 1024

export const sandboxManifestSchema = z
  .object({
    schemaVersion: z.literal('sandbox-manifest/1'),
    outputs: z
      .array(
        z
          .object({
            name: z.string().regex(SANDBOX_OUTPUT_NAME),
            mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
            sha256: z.string().regex(/^[0-9a-f]{64}$/),
            bytes: z.number().int().positive(),
            assetId: z.string().min(1).max(64)
          })
          .strict()
      )
      .max(SANDBOX_MAX_OUTPUT_FILES),
    notes: z.array(z.string().max(2000)).max(20)
  })
  .strict()

export type SandboxManifest = z.infer<typeof sandboxManifestSchema>

export type SandboxRunResult =
  | { ok: true; manifest: SandboxManifest; durationMs: number; exitCode: 0 }
  | {
      ok: false
      code: string
      detail?: string
      stderrPreview?: string
      durationMs: number
      exitCode: number | null
      signal: string | null
    }

export interface SandboxBackend {
  availability(): Promise<SandboxAvailability>
  run(input: SandboxRunInput): Promise<SandboxRunResult>
}
