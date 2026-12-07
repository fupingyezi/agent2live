/** 运行节点的语义状态；UI 图标状态由最终适配器映射。 */
export type RunPhase = 'pending' | 'running' | 'settled' | 'failed' | 'cancelled'

/** 过程组归类只依赖工具身份，不依赖参数或结果内容。 */
export type ToolCategory =
  | 'dispatch'
  | 'generate'
  | 'inspect'
  | 'locate'
  | 'preview'
  | 'read'
  | 'code'
  | 'questions'
  | 'tools'
