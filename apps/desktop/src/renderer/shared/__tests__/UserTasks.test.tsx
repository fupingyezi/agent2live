// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ApiClient } from '../http/client'
import { ProjectTasks } from '../UserTasks'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('project todos', () => {
  it('shows step progress, reschedules and cancels only the selected project reminder', async () => {
    const request = vi.spyOn(ApiClient.prototype, 'request').mockResolvedValue({
      items: [
        {
          id: 't',
          title: '整理图层',
          status: 'open',
          version: 3,
          progress: '2/3',
          steps: ['发型', '眼睛', '嘴巴'].map((title, i) => ({ title, done: i < 2 })),
          reminder: {
            id: 'rem',
            localTime: '2028-01-01T10:00',
            timezone: 'Asia/Shanghai',
            repeat: 'daily',
            nextAt: Date.parse('2028-01-01T02:00Z')
          }
        }
      ]
    })
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ProjectTasks projectId="project-a" />
      </QueryClientProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: '项目待办 2/3' }))
    fireEvent.click(await screen.findByRole('button', { name: '改期' }))
    fireEvent.change(screen.getByLabelText('提醒时间'), { target: { value: '2028-02-03T11:30' } })
    fireEvent.click(screen.getByRole('button', { name: '保存提醒' }))
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        '/api/v1/user-tasks/project/project-a/t/reminder',
        expect.objectContaining({
          method: 'PUT',
          ifMatch: 3,
          body: { localTime: '2028-02-03T11:30', timezone: 'Asia/Shanghai', repeat: 'daily' }
        })
      )
    )
    fireEvent.click(await screen.findByRole('button', { name: '取消提醒' }))
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        '/api/v1/user-tasks/project/project-a/t/reminder',
        expect.objectContaining({ method: 'DELETE', ifMatch: 3 })
      )
    )
  })
})
