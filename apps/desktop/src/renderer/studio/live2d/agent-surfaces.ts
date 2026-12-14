/** Live2D 四阶段使用的 Agent surface 标识。 */
export const AGENT_SURFACES = {
  prepare: 'live2d.prepare',
  layers: 'live2d.layers',
  psd: 'live2d.psd',
  rig: 'live2d.rig'
} as const

export type AgentStage = keyof typeof AGENT_SURFACES
