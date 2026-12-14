/** 角色总览页，展示角色列表和进入创作流程的入口。 */
export { CharactersPage } from './CharactersPage'

/** 桌宠总览页，展示已创建桌宠并进入创建或设置流程。 */
export { PetsPage } from './PetsPage'

/** 桌宠设置页，预览模型并配置窗口、人格和运行选项。 */
export { PetSettingsPage } from './PetSettingsPage'

/** 桌宠聊天记录页，按会话浏览完整历史并继续对话。 */
export { PetChatPage } from './PetChatPage'

/** 桌宠记忆页，筛选并管理长期记忆。 */
export { PetMemoryPage } from './PetMemoryPage'

/** 新建角色页，收集角色基础信息并创建角色。 */
export { NewCharacterPage } from './NewCharacterPage'

/** 创建结果页，展示初始化版本并交接至角色卡片或工作台。 */
export { CharacterCreatedPage } from './CharacterCreatedPage'

/** 角色驾驶舱页，汇总项目进度、谱系和备份。 */
export { CharacterCockpitPage } from './CharacterCockpitPage'

/** 立绘工作台页，加载项目并组合 Prompt 与版本工作流。 */
export { ArtWorkbenchPage } from './ArtWorkbenchPage'

/** 模型 tab 展示面板：服务商行列表，动作由页面承接。 */
export { ProvidersPanel } from './ProvidersPage'
export type { ProviderProbeState } from './ProvidersPage'
export { ModelsAndAgentsPage } from './ModelsAndAgentsPage'
export { PermissionsPage } from './PermissionsPage'
export { SettingsPage } from './SettingsPage'
export { ToolsAndSkillsPage } from './ToolsAndSkillsPage'

/** Live2D 工作台路由入口，按项目、版本和阶段解析页面。 */
export { Live2DRoutes } from '@studio/live2d'
export { AboutPage } from './AboutPage'
