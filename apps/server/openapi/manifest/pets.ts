import { createPetInputSchema, updatePetInputSchema } from '@agent2live/contracts'
import { empty, id, json, params, type OperationSpec } from './types'

export const petOperations: OperationSpec[] = [
  {
    group: 'pet',
    method: 'GET',
    path: '/api/v1/pets',
    operationId: 'pets.list',
    tag: '桌宠',
    summary: '列出桌宠',
    responses: { 200: json('PetListResponse') }
  },
  {
    group: 'pet',
    method: 'GET',
    path: '/api/v1/pet-models/eligible',
    operationId: 'pets.eligibleModels',
    tag: '桌宠',
    summary: '列出可创建桌宠的模型',
    responses: { 200: json('PetEligibleModelListResponse') }
  },
  {
    group: 'pet',
    method: 'POST',
    path: '/api/v1/pets',
    operationId: 'pets.create',
    tag: '桌宠',
    summary: '创建桌宠',
    request: { kind: 'json', schema: createPetInputSchema },
    responseHeaders: ['etag', 'location'],
    responses: { 201: json('PetDto') }
  },
  {
    group: 'pet',
    method: 'GET',
    path: '/api/v1/pets/:id',
    operationId: 'pets.get',
    tag: '桌宠',
    summary: '获取桌宠',
    params: params({ id: id('pet') }),
    responseHeaders: ['etag'],
    responses: { 200: json('PetDto') }
  },
  {
    group: 'pet',
    method: 'PATCH',
    path: '/api/v1/pets/:id',
    operationId: 'pets.update',
    tag: '桌宠',
    summary: '更新桌宠名称与窗口配置',
    params: params({ id: id('pet') }),
    request: { kind: 'json', schema: updatePetInputSchema },
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('PetDto') }
  },
  {
    group: 'pet',
    method: 'DELETE',
    path: '/api/v1/pets/:id',
    operationId: 'pets.delete',
    tag: '桌宠',
    summary: '删除未启用桌宠',
    params: params({ id: id('pet') }),
    headers: ['if-match'],
    responses: { 204: empty }
  },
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
