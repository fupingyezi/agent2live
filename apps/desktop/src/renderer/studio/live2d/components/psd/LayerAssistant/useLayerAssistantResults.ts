import React from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNotification } from '@agent2live/ui-kit'
import { isTerminalRunStatus, type AgentRunStatus } from '@agent2live/contracts'
import type { AgentSessionsController } from '@renderer/shared'
import { useAutoRunResult } from '../../assistant'
import { live2dKeys } from '../../../api/keys'
import { listFacialExpressionResults, listLayerAgentRuns } from '../../../api/queries'
import type { Live2DDocumentDto, Live2DEditRunDto, Live2DFacialExpressionResultDto } from '../../../api/types'

/** 已处理或失败的候选不再占用对话流。 */
function isSettledCandidate(candidate: Live2DEditRunDto): boolean {
  return candidate.status === 'accepted' || candidate.status === 'rejected' || candidate.status === 'failed'
}

function facialResultsSettled(items: readonly Live2DFacialExpressionResultDto[]): boolean {
  return items.length > 0 && items.every((item) => item.status !== 'pending' && item.status !== 'running')
}

function useFacialResults(
  document: Live2DDocumentDto,
  runStatus: AgentRunStatus | null,
  submittedFacialRunId: string | null,
  runIds: ReadonlySet<string>
) {
  return useQuery({
    queryKey: live2dKeys.facialExpressionResults(document.id),
    queryFn: ({ signal }) => listFacialExpressionResults(document.id, signal),
    refetchInterval: (query) => {
      if (runStatus !== null && !isTerminalRunStatus(runStatus)) return 2000
      // 运行终态可能早于领域候选收尾；继续读取本轮尚未结算的动作。
      const items = (query.state.data ?? []).filter((item) => item.agentRunId === submittedFacialRunId)
      if (submittedFacialRunId !== null && !facialResultsSettled(items)) return 2000
      const unfinished = (query.state.data ?? []).some(
        (item) => runIds.has(item.agentRunId) && (item.status === 'pending' || item.status === 'running')
      )
      return unfinished ? 2000 : false
    }
  })
}

/** 候选读取失败只通过全局通知提示一次，不在对话底栏插入会改变高度的提示条。 */
function useCandidatesErrorNotice(isError: boolean): void {
  const { notify } = useNotification()
  const reportedRef = React.useRef(false)

  React.useEffect(() => {
    if (!isError) {
      reportedRef.current = false
      return
    }
    if (reportedRef.current) return
    reportedRef.current = true
    notify({ tone: 'danger', title: '改动读取失败', message: '请稍后重试。' })
  }, [isError, notify])
}

function useLayerResultQueries(
  document: Live2DDocumentDto,
  runStatus: AgentRunStatus | null,
  currentFacialRunId: string | null,
  runIds: ReadonlySet<string>
) {
  const facialResultsQuery = useFacialResults(document, runStatus, currentFacialRunId, runIds)
  const allFacialResults = facialResultsQuery.data ?? []
  const facialResults = allFacialResults.filter((item) => runIds.has(item.agentRunId))
  const currentFacialResults = facialResults.filter((item) => item.agentRunId === currentFacialRunId)
  const candidatesQuery = useQuery({
    queryKey: live2dKeys.layerAgentRuns(document.id),
    queryFn: ({ signal }) => listLayerAgentRuns(document.id, signal),
    refetchInterval: (query) => {
      if (runStatus !== null && !isTerminalRunStatus(runStatus)) return 2000
      return hasMissingCandidates(facialResults, query.state.data ?? []) ? 2000 : false
    }
  })
  useCandidatesErrorNotice(candidatesQuery.isError || facialResultsQuery.isError)
  return {
    loaded: facialResultsQuery.isSuccess && candidatesQuery.isSuccess,
    allCandidates: candidatesQuery.data ?? [],
    facialResults,
    currentFacialResults
  }
}

function hasMissingCandidates(
  results: readonly Live2DFacialExpressionResultDto[],
  candidates: readonly Live2DEditRunDto[]
): boolean {
  const ids = new Set(candidates.map((item) => item.id))
  return results.some((item) => item.candidateId !== null && !ids.has(item.candidateId))
}

function sessionRunIdsOf(chat: AgentSessionsController, submittedRunId: string | null): Set<string> {
  if (chat.currentSessionId === null) return new Set()
  const ids = new Set((chat.currentSession?.runs ?? []).map((run) => run.id))
  // 本地刚提交的运行可能尚未进入会话详情。
  if (submittedRunId !== null) ids.add(submittedRunId)
  return ids
}

function useFacialReview(sessionId: string | null) {
  const [review, setReview] = React.useState<{ sessionId: string; runId: string } | null>(null)
  const openReview = React.useCallback(
    (id: string): void => {
      if (sessionId !== null) setReview({ sessionId, runId: id })
    },
    [sessionId]
  )
  React.useEffect(() => {
    setReview((current) => (current?.sessionId === sessionId ? current : null))
  }, [sessionId])
  const closeReview = (): void => setReview(null)
  return { reviewRunId: review?.sessionId === sessionId ? review.runId : null, openReview, closeReview }
}

interface LayerAssistantResultsInput {
  document: Live2DDocumentDto
  chat: AgentSessionsController
  runId: string | null
  runStatus: AgentRunStatus | null
  submittedRunId: string | null
}

/** 表情审核与候选读取共享同一会话范围；历史记录不触发自动打开。 */
export function useLayerAssistantResults({
  document,
  chat,
  runId,
  runStatus,
  submittedRunId
}: LayerAssistantResultsInput) {
  const [submittedFacialRunId, markFacialRun] = React.useState<string | null>(null)
  const runIds = sessionRunIdsOf(chat, submittedRunId)
  const currentFacialRunId =
    submittedRunId !== null && submittedFacialRunId === submittedRunId && runIds.has(submittedRunId)
      ? submittedRunId
      : null
  const { loaded, allCandidates, facialResults, currentFacialResults } = useLayerResultQueries(
    document,
    runStatus,
    currentFacialRunId,
    runIds
  )
  const candidates = allCandidates.filter(
    (candidate) => runIds.has(candidate.agentRunId) && !isSettledCandidate(candidate)
  )
  const facialRunIds = new Set(facialResults.map((item) => item.agentRunId))
  if (currentFacialRunId !== null) facialRunIds.add(currentFacialRunId)
  // 表情候选由逐项审核面板独占；普通图层优化仍保留原有候选卡。
  const inlineCandidates = candidates.filter(
    (candidate) => !facialRunIds.has(candidate.agentRunId) && candidate.context['facial'] === undefined
  )
  const { reviewRunId, openReview, closeReview } = useFacialReview(chat.currentSessionId)
  const readyForReview =
    facialResultsSettled(currentFacialResults) && !hasMissingCandidates(currentFacialResults, allCandidates)
  useAutoRunResult(
    loaded,
    null,
    readyForReview ? currentFacialRunId : null,
    currentFacialRunId,
    runStatus,
    openReview
  )
  const reviewResults = facialResults
    .filter((item) => item.agentRunId === reviewRunId)
    .sort((a, b) => a.order - b.order)
  const reviewCandidates = allCandidates.filter((item) => item.agentRunId === reviewRunId)
  const editorRunId =
    facialResults.find((item) => item.agentRunId === runId)?.agentRunId ?? facialResults[0]?.agentRunId
  return {
    allCandidates,
    candidates,
    inlineCandidates,
    facialResults,
    reviewResults,
    reviewCandidates,
    showEditor: editorRunId === reviewRunId,
    openReview,
    closeReview,
    markFacialRun
  }
}
