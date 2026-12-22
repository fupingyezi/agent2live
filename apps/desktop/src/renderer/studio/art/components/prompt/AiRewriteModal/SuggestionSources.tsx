import React, { useState } from 'react'
import { Button, InlineNotice } from '@agent2live/ui-kit'
import type { PromptSuggestionDto } from '@studio/api'

interface SuggestionSourcesProps {
  suggestion: PromptSuggestionDto
}

export const SuggestionSources: React.FC<SuggestionSourcesProps> = ({ suggestion }) => {
  const [failed, setFailed] = useState(false)
  const { webSources = [], fileSources = [], agentRunId } = suggestion

  const open = async (sourceId: string) => {
    setFailed(false)
    try {
      await window.agent2live.openWebSource(agentRunId, sourceId)
    } catch {
      setFailed(true)
    }
  }
  return (
    <>
      {suggestion.warnings.length > 0 && (
        <InlineNotice tone="info">{suggestion.warnings.join(' ')}</InlineNotice>
      )}
      {(webSources.length > 0 || fileSources.length > 0) && (
        <section aria-label="查证来源">
          <strong>查证来源</strong>
          {webSources.map((source) => (
            <div key={source.sourceId}>
              <Button variant="quiet" size="sm" title={source.url} onClick={() => void open(source.sourceId)}>
                <bdi>{source.title}</bdi> · {new URL(source.url).hostname}
              </Button>
            </div>
          ))}
          {fileSources.map((file) => (
            <div key={JSON.stringify(file)}>
              {file.name} / {file.path} · 第 {file.line} 行
            </div>
          ))}
          {failed && <InlineNotice tone="danger">无法打开来源，请检查浏览器设置。</InlineNotice>}
        </section>
      )}
    </>
  )
}
