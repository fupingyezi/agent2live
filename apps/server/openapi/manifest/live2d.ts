import {
  createLive2DProjectInputSchema,
  createLive2DProjectVersionInputSchema,
  openLive2DProjectVersionInputSchema,
  setLive2DStageInputSchema
} from '@agent2live/contracts'
import { id, json, params, type OperationSpec } from './types'

export const live2dOperations: OperationSpec[] = [
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/art-projects/:id/live2d-projects',
    operationId: 'live2d.projects.create',
    tag: 'Live2D',
    summary: '从活动立绘创建 Live2D 项目',
    params: params({ id: id('artp') }),
    request: { kind: 'json', schema: createLive2DProjectInputSchema },
    headers: ['idempotency-key'],
    responseHeaders: ['etag', 'location'],
    responses: { 201: json('Live2DProjectDto') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/art-projects/:id/live2d-projects',
    operationId: 'live2d.projects.list',
    tag: 'Live2D',
    summary: '列出艺术项目下的 Live2D 项目',
    params: params({ id: id('artp') }),
    responses: { 200: json('Live2DProjectListResponse') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-projects/:id',
    operationId: 'live2d.projects.get',
    tag: 'Live2D',
    summary: '获取 Live2D 项目',
    params: params({ id: id('l2d') }),
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DProjectDto') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-projects/:id/versions',
    operationId: 'live2d.versions.list',
    tag: 'Live2D',
    summary: '列出 Live2D 项目版本',
    params: params({ id: id('l2d') }),
    responses: { 200: json('Live2DProjectVersionListResponse') }
  },
  {
    group: 'live2d',
    method: 'POST',
    path: '/api/v1/live2d-projects/:id/versions',
    operationId: 'live2d.versions.create',
    tag: 'Live2D',
    summary: '从来源立绘创建 Live2D 项目版本',
    description:
      '响应体是新版本 DTO；ETag 是这次写入推进后的 Live2D 项目 rowVersion，后续 active-version 条件写继续使用该值。',
    params: params({ id: id('l2d') }),
    request: { kind: 'json', schema: createLive2DProjectVersionInputSchema },
    headers: ['if-match', 'idempotency-key'],
    responseHeaders: ['etag', 'location'],
    responses: { 201: json('Live2DProjectVersionDto') }
  },
  {
    group: 'live2d',
    method: 'PATCH',
    path: '/api/v1/live2d-projects/:id/active-version',
    operationId: 'live2d.versions.open',
    tag: 'Live2D',
    summary: '切换到历史 Live2D 项目版本',
    params: params({ id: id('l2d') }),
    request: { kind: 'json', schema: openLive2DProjectVersionInputSchema },
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DProjectDto') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-project-versions/:id',
    operationId: 'live2d.projectVersions.get',
    tag: 'Live2D',
    summary: '获取 Live2D 项目版本',
    params: params({ id: id('l2dpv') }),
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DProjectVersionDto') }
  },
  {
    group: 'live2d',
    method: 'GET',
    path: '/api/v1/live2d-project-versions/:id/documents',
    operationId: 'live2d.projectVersions.documents.list',
    tag: 'Live2D',
    summary: '列出 Live2D 项目版本的编辑文档',
    params: params({ id: id('l2dpv') }),
    responses: { 200: json('Live2DDocumentListResponse') }
  },
  {
    group: 'live2d',
    method: 'PATCH',
    path: '/api/v1/live2d-project-versions/:id/stage',
    operationId: 'live2d.projectVersions.stage',
    tag: 'Live2D',
    summary: '更新 Live2D 项目版本阶段',
    params: params({ id: id('l2dpv') }),
    request: { kind: 'json', schema: setLive2DStageInputSchema },
    headers: ['if-match'],
    responseHeaders: ['etag'],
    responses: { 200: json('Live2DProjectVersionDto') }
  }
]
