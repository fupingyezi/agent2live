import {
  commitPetLaunchInputSchema,
  createPetInputSchema,
  failPetLaunchInputSchema,
  updatePetInputSchema
} from '@agent2live/contracts'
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
  },
  {
    group: 'pet',
    method: 'POST',
    path: '/api/v1/pets/:id/launches',
    operationId: 'pets.launches.create',
    tag: '桌宠',
    summary: '准备启用桌宠',
    description: '创建短时生效的 launch，不改变当前 enabled 桌宠。',
    params: params({ id: id('pet') }),
    responses: { 201: json('PetLaunchStartResult') }
  },
  {
    group: 'pet',
    method: 'POST',
    path: '/api/v1/pets/:id/deactivate',
    operationId: 'pets.deactivate',
    tag: '桌宠',
    summary: '取消启用桌宠',
    description: '原子清除当前 enabled 桌宠，不删除模型、绑定与设置。',
    params: params({ id: id('pet') }),
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('PetDto') }
  },
  {
    group: 'pet',
    method: 'GET',
    path: '/api/v1/pets/active/runtime',
    operationId: 'pets.activeRuntime',
    tag: '桌宠',
    summary: '获取当前桌宠运行信息',
    responses: { 200: json('PetRuntimeDto') }
  },
  {
    group: 'pet',
    method: 'GET',
    path: '/api/v1/pets/:id/runtime',
    operationId: 'pets.runtime',
    tag: '桌宠',
    summary: '获取桌宠运行信息',
    description: '只读取当前桌宠的模型、绑定与窗口信息，不创建 launch，也不改变启用状态。',
    params: params({ id: id('pet') }),
    responses: { 200: json('PetRuntimeDto') }
  },
  {
    group: 'pet',
    method: 'GET',
    path: '/api/v1/pet-launches/:id',
    operationId: 'petLaunches.get',
    tag: '桌宠',
    summary: '获取桌宠运行信息',
    params: params({ id: id('petLaunch') }),
    responses: { 200: json('PetRuntimeDto') }
  },
  {
    group: 'pet',
    method: 'POST',
    path: '/api/v1/pet-launches/:id/commit',
    operationId: 'petLaunches.commit',
    tag: '桌宠',
    summary: '提交桌宠启用',
    description: '模型 artifact 与 idle 校验通过后，原子替换当前 enabled 桌宠。',
    params: params({ id: id('petLaunch') }),
    request: { kind: 'json', schema: commitPetLaunchInputSchema },
    responseHeaders: ['etag'],
    responses: { 200: json('PetDto') }
  },
  {
    group: 'pet',
    method: 'POST',
    path: '/api/v1/pet-launches/:id/fail',
    operationId: 'petLaunches.fail',
    tag: '桌宠',
    summary: '记录桌宠启用失败',
    params: params({ id: id('petLaunch') }),
    request: { kind: 'json', schema: failPetLaunchInputSchema },
    responses: { 200: json('PetLaunchDto') }
  }
]
