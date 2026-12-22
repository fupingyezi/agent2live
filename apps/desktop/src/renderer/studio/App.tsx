import { ToolReview, ReminderDelivery } from '@renderer/shared'
import React from 'react'
import { Navigate, Route, RouterProvider, createHashRouter, createRoutesFromElements } from 'react-router-dom'
import { NotificationProvider, type EmptyProps } from '@agent2live/ui-kit'
import { StudioAppShell } from '@studio/components'
import {
  ArtWorkbenchPage,
  AboutPage,
  CharacterCreatedPage,
  CharacterCockpitPage,
  CharactersPage,
  Live2DRoutes,
  ModelsAndAgentsPage,
  NewCharacterPage,
  PetChatPage,
  PetMemoryPage,
  PetSettingsPage,
  PetsPage,
  PermissionsPage,
  SettingsPage,
  ToolsAndSkillsPage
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
      <Route path="pets" element={<PetsPage />} />
      <Route path="pets/:id" element={<PetSettingsPage />} />
      <Route path="pets/:id/chat" element={<PetChatPage />} />
      <Route path="pets/:id/memory" element={<PetMemoryPage />} />
      <Route path="tools" element={<ToolsAndSkillsPage />} />
      <Route path="agents" element={<ModelsAndAgentsPage />} />
      <Route path="settings" element={<SettingsPage />} />
      <Route path="settings/about" element={<AboutPage />} />
      <Route path="settings/permissions" element={<PermissionsPage />} />
      <Route path="settings/providers" element={<Navigate to="/agents?tab=models" replace />} />
      <Route path="characters/:characterId/live2d/*" element={<Live2DRoutes />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Route>
  )
)

export const App: React.FC<EmptyProps> = () => (
  <NotificationProvider>
    <ReminderDelivery />
    <ToolReview />
    <RouterProvider router={router} />
  </NotificationProvider>
)
