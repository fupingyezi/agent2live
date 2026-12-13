import type { SchemaMeta } from './types'

/** 桌宠模型导入与运行时模型的中文元数据。 */
export const petSchemaMeta: Record<string, SchemaMeta> = {
  PetModelImportResult: {
    title: '桌宠外部模型导入结果',
    description: '通过静态校验、可在后续创建桌宠时使用的独立 Live2D 模型产物',
    example: {
      importId: 'pmi_01M9Q76H8A7FJ6Q4C1Z3Y5X2V0',
      artifactId: 'mdl_01M9Q76H8B2D4E6F8G0H2J4K6M',
      displayName: 'Haru',
      entry: 'Haru.model3.json',
      capabilities: {
        motions: ['Idle'],
        expressions: 1,
        physics: true,
        pose: false
      }
    },
    properties: {
      importId: '模型导入 ID',
      artifactId: '模型产物 ID',
      displayName: '默认显示名称',
      entry: 'Live2D 模型入口文件',
      capabilities: '模型声明的动作、表情、物理和姿态能力'
    }
  }
}
