import type { PetPanelRequest } from './ipc-contracts'

/** 头顶菜单占位：32px 按钮行加上与模型头顶的 12px 间距。 */
export const PET_WINDOW_MENU_ZONE = 44

/**
 * 顶部总预留：菜单区之上容纳任务状态条、完成提醒与聊天列的最大叠放
 * （气泡含错误行与查看全文约 122px，输入框含错误行与多行增长最高 129px，另加间距）。
 */
export const PET_WINDOW_TOP_RESERVE = 320

/** 旁侧面板区宽度：按最宽的完整对话面板预留。 */
export const PET_WINDOW_PANEL_ZONE_WIDTH = 452

/**
 * 桌宠堆叠区的设计宽度：所有头顶浮层（聊天列 268、任务条 262、完成提醒 180、入口菜单 112）
 * 都在该区内以模型头顶轴线居中；模型视口更窄时宠物区仍保持此宽度，画布在区内水平居中。
 */
export const PET_WINDOW_STACK_WIDTH = 336

/** 旁侧面板区高度：按最高的完整对话面板加边距预留，模型较矮时托底。 */
export const PET_WINDOW_PANEL_STACK_HEIGHT = 648

/** 窗口恒定携带的旁侧面板区扩展；窗口按全部内容同时可见计算，不随面板开合变化。 */
export const PET_WINDOW_PANEL_ZONE: PetPanelRequest = {
  width: PET_WINDOW_PANEL_ZONE_WIDTH,
  height: PET_WINDOW_PANEL_STACK_HEIGHT,
  side: 'left'
}

/** 模型基准尺寸转换为窗口的宠物区尺寸：堆叠区宽度下限加上顶部总预留。 */
export function petWindowBaseSize(model: { width: number; height: number }): {
  width: number
  height: number
} {
  return {
    width: Math.max(model.width, PET_WINDOW_STACK_WIDTH),
    height: model.height + PET_WINDOW_TOP_RESERVE
  }
}
