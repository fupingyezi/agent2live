/** 桌宠画布的模型加载与尺寸上报。 */
export { usePetCanvasModel } from './usePetCanvasModel'

/** 快捷对话的发送、流式回复与重试状态。 */
export { usePetChatRun } from './usePetChatRun'

export type {
  PetChatRunController,
  PetChatRunModel,
  PetChatRunStatus,
  UsePetChatRunOptions
} from './usePetChatRun'

/** 桌宠动作反馈。 */
export { usePetMotion } from './usePetMotion'

export type { PetMotionActions } from './usePetMotion'

/** 快捷聊天、任务状态和完整对话面板的开合。 */
export { PET_PANEL_REQUESTS, usePetPanels } from './usePetPanels'

export type { PetPanel, PetPanelsController, UsePetPanelsOptions } from './usePetPanels'

/** 桌宠运行时加载、启动提交与错误重试。 */
export { usePetRuntime } from './usePetRuntime'

export type { PetRuntimeLoader } from './usePetRuntime'

/** 头顶任务条与完成提醒的任务投影。 */
export { petTaskKeys, usePetTasks } from './usePetTasks'

export type { PetTaskCompletion } from './usePetTasks'

/** 开发态模型测试快捷键。 */
export { usePetTestControls } from './usePetTestControls'

/** 窗口点击穿透与悬停菜单交互。 */
export { usePetWindow } from './usePetWindow'

export type { PetWindowController, PetWindowOptions } from './usePetWindow'

/** 启动握手与窗口尺寸上报。 */
export { usePetWindowBinding } from './usePetWindowBinding'

export type { PetWindowBinding } from './usePetWindowBinding'
