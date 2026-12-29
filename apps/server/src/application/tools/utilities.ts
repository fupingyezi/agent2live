import { z } from 'zod'
import { toolParametersJson } from '@agent2live/agent-runtime'
import { UTILITIES_SERVER_ID } from '../../platform/agent/tool-selection'
import type { McpToolCallResult } from '../mcp/client'
import type { BuiltinMcpSource } from '../mcp/tool-server'

function failure(message: string): McpToolCallResult {
  return { isError: true, content: { error: message } }
}

function utility<T>(
  name: string,
  description: string,
  schema: z.ZodType<T>,
  run: (args: T) => McpToolCallResult
) {
  return {
    descriptor: { name, description, inputSchema: toolParametersJson(schema) },
    call(args: unknown) {
      const input = schema.safeParse(args)
      if (!input.success) return failure('参数不符合工具要求，请检查字段、单位和数值范围。')
      return run(input.data)
    }
  }
}

const units = {
  mm: ['length', 0.001],
  cm: ['length', 0.01],
  m: ['length', 1],
  km: ['length', 1000],
  in: ['length', 0.0254],
  ft: ['length', 0.3048],
  mi: ['length', 1609.344],
  g: ['mass', 1],
  kg: ['mass', 1000],
  lb: ['mass', 453.59237],
  ms: ['time', 0.001],
  s: ['time', 1],
  min: ['time', 60],
  h: ['time', 3600],
  day: ['time', 86400],
  deg: ['angle', Math.PI / 180],
  rad: ['angle', 1],
  C: ['temperature', 1],
  F: ['temperature', 5 / 9]
} as const

type Unit = keyof typeof units

const unit = z.enum(Object.keys(units) as [Unit, ...Unit[]])

const dimension = z.number().int().min(1).max(1_000_000)

const tools = [
  utility(
    'convert_unit',
    '换算长度、质量、时长、角度或温度，同类单位之间转换。C 为摄氏度，F 为华氏度。',
    z.object({ value: z.number().finite(), from: unit, to: unit }).strict(),
    ({ value, from, to }) => {
      const [kind, factor] = units[from]
      const [target, divisor] = units[to]
      if (kind !== target) return failure('只能换算同类单位。')
      const result =
        from === to ? value : (value - (from === 'F' ? 32 : 0)) * (factor / divisor) + (to === 'F' ? 32 : 0)
      if (!Number.isFinite(result)) return failure('换算结果超出数值范围。')
      return { isError: false, content: { value: result, unit: to } }
    }
  ),
  utility(
    'hex_to_rgb',
    '将三位或六位 HEX 颜色转换为 0 到 255 的 RGB 通道值。',
    z.object({ hex: z.string().regex(/^#?(?:[a-fA-F0-9]{3}|[a-fA-F0-9]{6})$/) }).strict(),
    ({ hex }) => {
      const digits = hex.replace(/^#/, '')
      const rgb = Number.parseInt(digits.length === 3 ? digits.replace(/./g, '$&$&') : digits, 16)
      return { isError: false, content: { red: rgb >> 16, green: (rgb >> 8) & 255, blue: rgb & 255 } }
    }
  ),
  utility(
    'fit_image',
    '计算图片在限定宽高内等比缩放后的整数像素尺寸，允许放大，不裁剪，不读取或修改图片。',
    z.object({ width: dimension, height: dimension, maxWidth: dimension, maxHeight: dimension }).strict(),
    ({ width, height, maxWidth, maxHeight }) => {
      const scale = Math.min(maxWidth / width, maxHeight / height)
      return {
        isError: false,
        content: {
          width: Math.max(1, Math.round(width * scale)),
          height: Math.max(1, Math.round(height * scale))
        }
      }
    }
  )
]

/** 复用本机 MCP 来源的目录和审计，客户端直接在进程内处理，不启动命令。 */
export const utilitiesSource: BuiltinMcpSource = {
  id: UTILITIES_SERVER_ID,
  name: '离线实用工具',
  transport: 'stdio',
  risk: 'read',
  client: {
    async listTools() {
      return tools.map(({ descriptor }) => structuredClone(descriptor))
    },
    async callTool(name, args, { signal }) {
      signal.throwIfAborted()
      const tool = tools.find(({ descriptor }) => descriptor.name === name)
      return tool ? tool.call(args) : failure('未知工具。')
    },
    async close() {}
  }
}
