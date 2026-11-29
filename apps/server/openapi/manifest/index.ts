import { agentOperations } from './agent'
import { characterProjectOperations } from './characters'
import { generationOperations } from './generations'
import { live2dOperations } from './live2d'
import { promptOperations } from './prompt'
import { resourceOperations } from './resources'
import { systemOperations } from './system'
import type { OperationSpec } from './types'

export const manifest: OperationSpec[] = [
  ...systemOperations,
  ...characterProjectOperations,
  ...promptOperations,
  ...generationOperations,
  ...resourceOperations,
  ...agentOperations,
  ...live2dOperations
]
