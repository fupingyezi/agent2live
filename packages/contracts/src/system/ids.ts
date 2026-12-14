import { ulid } from 'ulid'

export const ID_PREFIXES = {
  character: 'chr',
  artProject: 'artp',
  projectFork: 'frk',
  asset: 'ast',
  assetProvenance: 'aprov',
  assetLink: 'alink',
  promptInput: 'pin',
  promptDraft: 'pd',
  promptVersion: 'pv',
  promptSuggestion: 'psg',
  characterBrief: 'cbv',
  promptReverse: 'prv',
  promptSync: 'psy',
  generation: 'gen',
  generationCandidate: 'cand',
  artVersion: 'av',
  live2dProject: 'l2d',
  live2dProjectVersion: 'l2dpv',
  live2dDocument: 'l2ddoc',
  live2dEditOperation: 'l2dop',
  live2dEditRun: 'l2drun',
  live2dAudit: 'l2daud',
  live2dAuditDecision: 'l2ddec',
  live2dPsdAsset: 'psd',
  modelBuild: 'bld',
  modelBundle: 'bnd',
  modelArtifact: 'mdl',
  pet: 'pet',
  personaVersion: 'per',
  runtimeBinding: 'rtb',
  petLaunch: 'plt',
  petModelImport: 'pmi',
  petMemory: 'pmem',
  externalTask: 'extt',
  job: 'job',
  jobEvent: 'jev',
  providerConnection: 'conn',
  providerInvocation: 'pinv',
  backup: 'bkp',
  secretRef: 'sec',
  request: 'req',
  trace: 'trc',
  agentSession: 'ases',
  agentRun: 'arun',
  agentEvent: 'aevt',
  agentToolInvocation: 'atin',
  agentApproval: 'aapr',
  agentApprovalProof: 'aprf',
  agentSandboxRun: 'asin',
  agentChildResult: 'acrs',
  agentRunInput: 'ainp',
  memorySpace: 'msp',
  toolSource: 'tsrc',
  customToolVersion: 'ctv',
  externalAgent: 'xag',
  externalRun: 'xrun',
  skill: 'skil',
  skillBinding: 'skbd'
} as const

export type EntityKind = keyof typeof ID_PREFIXES

const ULID_PART = /^[0-9A-HJKMNP-TV-Z]{26}$/

export function newId(kind: EntityKind): string {
  return `${ID_PREFIXES[kind]}_${ulid()}`
}

export function isId(kind: EntityKind, value: string): boolean {
  const prefix = `${ID_PREFIXES[kind]}_`
  return value.startsWith(prefix) && ULID_PART.test(value.slice(prefix.length))
}
