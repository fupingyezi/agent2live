import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GenerationDto } from '@studio/api'

const apiState = vi.hoisted(() => ({
  waitForAgentRun: vi.fn(),
  getGenerationByAgentRun: vi.fn()
}))

vi.mock('@studio/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@studio/api')>()),
  ...apiState
}))

import { waitForGeneration } from '../workbench-helpers'

function generation(overrides: Partial<GenerationDto> = {}): GenerationDto {
  return { errorMessage: null, ...overrides } as unknown as GenerationDto
}

beforeEach(() => {
  apiState.waitForAgentRun.mockReset()
  apiState.getGenerationByAgentRun.mockReset()
})

describe('waitForGeneration', () => {
  it('运行成功后返回生成记录', async () => {
    const record = generation()
    apiState.waitForAgentRun.mockResolvedValue({ status: 'completed' })
    apiState.getGenerationByAgentRun.mockResolvedValue(record)

    await expect(waitForGeneration('run_1')).resolves.toBe(record)
  })

  it('运行失败时改用生成记录里的可操作原因', async () => {
    apiState.waitForAgentRun.mockRejectedValue(
      new Error('AgentRun run_1 ended in failed (PROVIDER_CONTENT_REJECTED)')
    )
    apiState.getGenerationByAgentRun.mockResolvedValue(
      generation({
        errorMessage: '请修改提示词或参考图后重试（HTTP 400 · InputTextSensitiveContentDetected）'
      })
    )

    await expect(waitForGeneration('run_1')).rejects.toThrow(
      '请修改提示词或参考图后重试（HTTP 400 · InputTextSensitiveContentDetected）'
    )
  })

  it('生成记录缺失时保留运行错误', async () => {
    const runError = new Error('AgentRun run_1 ended in failed (PROVIDER_NOT_CONFIGURED)')
    apiState.waitForAgentRun.mockRejectedValue(runError)
    apiState.getGenerationByAgentRun.mockRejectedValue(new Error('RESOURCE_NOT_FOUND'))

    await expect(waitForGeneration('run_1')).rejects.toBe(runError)
  })
})
