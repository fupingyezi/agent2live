import { live2dRigAgentDefinitions } from '../../live2d/rig/rig-agent-workflow'

/** 绑定阶段注册到共享 Harness 的协调者与三个子定义。 */
export const live2dRigDefinitions = live2dRigAgentDefinitions

export {
  LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  LIVE2D_RIG_ANALYZE_ID,
  LIVE2D_RIG_EDIT_ID,
  LIVE2D_RIG_OPTIMIZE_ID,
  LIVE2D_RIG_VERIFY_ID
} from '../../live2d/rig/rig-agent-workflow'
