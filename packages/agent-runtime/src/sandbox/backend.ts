import { z } from 'zod'

export interface SandboxAvailability {
  available: boolean
  backend: string
  profileVersion: string
  reason?: string
}

export interface SandboxScriptInput {
  language: 'typescript' | 'javascript'
  source: string
}

export interface SandboxInputFile {
  assetId: string
  name: string
}

export interface SandboxRunInput {
  runId: string
  timeoutMs: number
  script: SandboxScriptInput
  inputs: SandboxInputFile[]
  signal: AbortSignal
}

export const SANDBOX_OUTPUT_NAME = /^[A-Za-z0-9._-]{1,64}$/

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
      .max(8),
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
      durationMs: number
      exitCode: number | null
      signal: string | null
    }

export interface SandboxBackend {
  availability(): Promise<SandboxAvailability>
  run(input: SandboxRunInput): Promise<SandboxRunResult>
}
