import { describe, expect, it } from 'vitest'
import {
  createChatWorkbenchState,
  reduceChatWorkbench,
  type ChatWorkbenchFailure
} from '../src/stories/chat-workbench-state'

describe('chat workbench state', () => {
  it('turns a sent prompt into visible run events and a result', () => {
    let state = createChatWorkbenchState()
    state = reduceChatWorkbench(state, { type: 'model', model: 'glm' })
    state = reduceChatWorkbench(state, { type: 'draft', value: '把眼睛高光提亮一档' })
    state = reduceChatWorkbench(state, { type: 'send' })

    expect(state.phase).toBe('thinking')
    expect(state.request?.model).toBe('glm')
    expect(state.messages.at(-1)?.content).toBe('把眼睛高光提亮一档')

    state = reduceChatWorkbench(state, { type: 'advance' })
    expect(state.phase).toBe('generating')
    state = reduceChatWorkbench(state, { type: 'advance' })
    expect(state.phase).toBe('applying')
    state = reduceChatWorkbench(state, { type: 'advance' })

    expect(state.phase).toBe('completed')
    expect(state.messages.at(-1)?.role).toBe('assistant')
    expect(state.response?.status).toBe('completed')
    expect(state.events.map((event) => event.status)).toEqual(['done', 'done', 'done'])
  })

  it('stops a failed request without fabricating a result', () => {
    const failure: ChatWorkbenchFailure = 'generation'
    let state = createChatWorkbenchState(failure)
    state = reduceChatWorkbench(state, { type: 'draft', value: '生成一版预览' })
    state = reduceChatWorkbench(state, { type: 'send' })
    state = reduceChatWorkbench(state, { type: 'advance' })
    state = reduceChatWorkbench(state, { type: 'advance' })

    expect(state.phase).toBe('error')
    expect(state.result).toBeUndefined()
    expect(state.response?.status).toBe('error')
    expect(state.events.at(-1)?.status).toBe('error')
  })

  it('retries the last request without duplicating its user message', () => {
    let state = createChatWorkbenchState()
    state = reduceChatWorkbench(state, { type: 'draft', value: '把眼睛高光提亮一档' })
    state = reduceChatWorkbench(state, { type: 'send' })
    state = reduceChatWorkbench(state, { type: 'stop' })

    state = reduceChatWorkbench(state, { type: 'retry' })

    const userMessages = state.messages.filter((message) => message.role === 'user')
    const requestUserMessages = state.request?.messages.filter(
      (message) => message.role === 'user'
    )
    expect(state.phase).toBe('thinking')
    expect(userMessages).toHaveLength(1)
    expect(requestUserMessages).toHaveLength(1)
    expect(userMessages[0]?.content).toBe('把眼睛高光提亮一档')
    expect(state.response).toBeUndefined()
  })

  it('supports attachments, applied results and conversation history', () => {
    let state = createChatWorkbenchState()
    state = reduceChatWorkbench(state, {
      type: 'attachment-add',
      attachment: { id: 'attachment-1', name: '眼睛-高光.png', description: '1080 × 720' }
    })
    state = reduceChatWorkbench(state, { type: 'draft', value: '把眼睛高光提亮一档' })
    state = reduceChatWorkbench(state, { type: 'send' })
    state = reduceChatWorkbench(state, { type: 'advance' })
    state = reduceChatWorkbench(state, { type: 'advance' })
    state = reduceChatWorkbench(state, { type: 'advance' })
    state = reduceChatWorkbench(state, { type: 'apply-result' })

    expect(state.attachments).toHaveLength(0)
    expect(state.messages.find((message) => message.role === 'user')?.attachments).toHaveLength(1)
    expect(state.applied).toBe(true)

    state = reduceChatWorkbench(state, { type: 'new-conversation' })
    expect(state.history).toHaveLength(1)
    expect(state.messages).toHaveLength(1)

    state = reduceChatWorkbench(state, {
      type: 'open-conversation',
      id: state.history[0]!.id
    })
    expect(state.messages.at(-1)?.role).toBe('assistant')
    expect(state.applied).toBe(true)
  })

  it('deletes a message or moves an edited user message back into the draft', () => {
    let state = createChatWorkbenchState()
    state = reduceChatWorkbench(state, { type: 'draft', value: '把眼睛高光提亮一档' })
    state = reduceChatWorkbench(state, { type: 'send' })
    const userMessage = state.messages.find((message) => message.role === 'user')!

    state = reduceChatWorkbench(state, { type: 'edit-message', id: userMessage.id })
    expect(state.draft).toBe('把眼睛高光提亮一档')
    expect(state.messages.some((message) => message.id === userMessage.id)).toBe(false)

    state = reduceChatWorkbench(state, { type: 'draft', value: '再亮一点' })
    state = reduceChatWorkbench(state, { type: 'send' })
    const nextUserMessage = state.messages.find((message) => message.role === 'user')!
    state = reduceChatWorkbench(state, { type: 'delete-message', id: nextUserMessage.id })
    expect(state.messages.some((message) => message.id === nextUserMessage.id)).toBe(false)
  })

  it('editing a completed prompt removes that turn and its assistant reply', () => {
    let state = createChatWorkbenchState()
    state = reduceChatWorkbench(state, { type: 'draft', value: '把眼睛高光提亮一档' })
    state = reduceChatWorkbench(state, { type: 'send' })
    state = reduceChatWorkbench(state, { type: 'advance' })
    state = reduceChatWorkbench(state, { type: 'advance' })
    state = reduceChatWorkbench(state, { type: 'advance' })
    const userMessage = state.messages.find((message) => message.role === 'user')!

    state = reduceChatWorkbench(state, { type: 'edit-message', id: userMessage.id })

    expect(state.draft).toBe('把眼睛高光提亮一档')
    expect(state.messages.map((message) => message.role)).toEqual(['assistant'])
    expect(state.result).toBeUndefined()
    expect(state.phase).toBe('idle')
  })
})
