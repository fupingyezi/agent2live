const promptWorkbenchPages = Object.freeze([
  'created-confirmation',
  'character-just-created',
  'overview',
  'new-character-empty',
  'new-character-full',
  'reference-editor',
  'reference-hover',
  'workbench-references',
  'workbench-candidates',
  'character-card'
])

const providerPages = Object.freeze(['providers'])

/** UI 证据采集覆盖的全部 Studio 页面名。 */
export const UI_EVIDENCE_PAGES = Object.freeze([...promptWorkbenchPages, ...providerPages])
