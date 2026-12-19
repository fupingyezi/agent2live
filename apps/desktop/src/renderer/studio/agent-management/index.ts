/** Agent 基建管理面的端点请求。 */
export {
  commitCustomTool,
  commitMcpImport,
  deleteExtension,
  detectExternalAgent,
  enableExtension,
  getAbout,
  installSkill,
  listAgents,
  listExternalAgents,
  listPermissionPolicies,
  listPetExtensions,
  previewCustomTool,
  previewMcpImport,
  previewSkill,
  updateExternalAgent,
  updatePermissionPolicy
} from './api'

export type { AboutDto, PetExtensionGroups } from './api'

/** 管理面页面骨架、资源卡与行内控件。 */
export {
  ManagementPage,
  InitialsAvatar,
  PageBar,
  ResourceCard,
  ResourceRow,
  RowIconButton,
  StatusChip,
  TextKey
} from './components'

export type {
  ChipTone,
  ManagementPageProps,
  InitialsAvatarProps,
  PageBarProps,
  ResourceCardProps,
  ResourceRowProps,
  RowIconButtonProps,
  StatusChipProps,
  TextKeyProps
} from './components'
