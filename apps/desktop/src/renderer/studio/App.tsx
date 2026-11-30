import React from 'react'
import { Navigate, Route, RouterProvider, createHashRouter, createRoutesFromElements } from 'react-router-dom'
import { NotificationProvider, type EmptyProps } from '@agent2live/design-system'
import { StudioAppShell } from '@studio/components'
import {
  ArtWorkbenchPage,
  CharacterCreatedPage,
  CharacterCockpitPage,
  CharactersPage,
  Live2DRoutes,
  NewCharacterPage,
  ProvidersPage
} from '@studio/routes'

// 数据路由是导航保护的前提：离开未保存的准备编辑需要拦截路由器跳转，
// 而不是只依赖浏览器关闭提示。
const router = createHashRouter(
  createRoutesFromElements(
    <Route element={<StudioAppShell />}>
      <Route index element={<CharactersPage />} />
      <Route path="characters/new" element={<NewCharacterPage />} />
      <Route path="characters/:characterId/created" element={<CharacterCreatedPage />} />
      <Route path="characters/:characterId" element={<CharacterCockpitPage />} />
      <Route path="characters/:characterId/art" element={<ArtWorkbenchPage />} />
      <Route path="settings/providers" element={<ProvidersPage />} />
      <Route path="characters/:characterId/live2d/*" element={<Live2DRoutes />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Route>
  )
)

export const App: React.FC<EmptyProps> = () => (
  <NotificationProvider>
    <RouterProvider router={router} />
  </NotificationProvider>
)
