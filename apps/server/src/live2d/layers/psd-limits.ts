export interface PsdLimits {
  maxBytes: number
  maxLayers: number
  maxWidth: number
  maxHeight: number
  maxDecodedPixels: number
}

/** 上传层与解析层共用同一组上限，避免路由按更大的读取上限放行不可解析的文件。 */
export const PSD_LIMITS: PsdLimits = {
  maxBytes: 209_715_200,
  maxLayers: 256,
  maxWidth: 8192,
  maxHeight: 8192,
  maxDecodedPixels: 268_435_456
}

const ROLE_KEYWORDS: ReadonlyArray<{ role: string; patterns: readonly string[] }> = [
  { role: 'hair_back', patterns: ['back hair', 'backhair', 'rear hair', 'hair-back', 'hair_back'] },
  {
    role: 'hair_front',
    patterns: ['front hair', 'fronthair', 'bangs', 'fringe', 'hair-front', 'hair_front']
  },
  { role: 'hair', patterns: ['hair'] },
  { role: 'face', patterns: ['face', 'cheek'] },
  { role: 'eyes', patterns: ['eye', 'iris', 'pupil', 'eyelash', 'eyebrow', 'brow'] },
  { role: 'mouth', patterns: ['mouth', 'lip', 'tongue', 'tooth', 'teeth'] },
  { role: 'body', patterns: ['body', 'neck', 'torso'] },
  { role: 'arms', patterns: ['arm', 'hand', 'shoulder'] },
  { role: 'legs', patterns: ['leg', 'foot', 'feet', 'thigh'] },
  {
    role: 'clothes',
    patterns: ['cloth', 'shirt', 'topwear', 'bottomwear', 'skirt', 'dress', 'jacket', 'shoe']
  }
]

const HAIR_ROLES = ['hair_front', 'hair_back'] as const

function roleCandidatesOf(role: string): readonly string[] {
  return role === 'hair' ? HAIR_ROLES : [role]
}

/**
 * 角色猜测只依据图层名，按关键词优先级返回；无法区分前后发时同时给出两个候选，
 * 由文档候选按层序占用，避免通用 hair 猜测被当作未知而落到 other。
 */
export function guessLayerRoles(name: string): string[] {
  const normalized = name.toLowerCase()
  const roles: string[] = []
  for (const entry of ROLE_KEYWORDS) {
    if (!entry.patterns.some((pattern) => normalized.includes(pattern))) continue
    for (const role of roleCandidatesOf(entry.role)) {
      if (!roles.includes(role)) roles.push(role)
    }
  }
  return roles.slice(0, 8)
}
