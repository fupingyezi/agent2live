import { json, type OperationSpec } from './types'

export const petOperations: OperationSpec[] = [
  {
    group: 'pet',
    method: 'POST',
    path: '/api/v1/pet-model-imports',
    operationId: 'pet.modelImports.create',
    tag: '桌宠',
    summary: '导入外部 Live2D 模型包',
    description: '完成 ZIP、路径、大小、moc3、纹理和资源引用校验，返回可供 Pet 创建使用的独立模型产物。',
    request: { kind: 'multipart-file', fileField: 'file', mediaTypes: ['application/zip'] },
    headers: ['idempotency-key'],
    responses: { 200: json('PetModelImportResult'), 201: json('PetModelImportResult') }
  }
]
