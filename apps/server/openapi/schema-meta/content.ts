import type { SchemaMeta } from './types'

const characterExample = {
  id: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
  title: '星野铃',
  summary: '在雨夜便利店打工的银发少女',
  activeBriefVersionId: 'cbv_01M8Y3K2DZ7S3G3EDTM9B594F2',
  createdAt: '2026-12-01T09:30:00.000Z',
  updatedAt: '2026-12-03T08:15:30.000Z',
  rowVersion: 3
}

const briefExample = {
  id: 'cbv_01M8Y3K2DZ7S3G3EDTM9B594F2',
  characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
  parentVersionId: null,
  schemaVersion: 'character-brief/1',
  content: {
    schemaVersion: 'character-brief/1',
    identity: {
      fullName: '星野铃',
      givenName: '铃',
      aliases: ['小铃'],
      codeNames: [],
      age: '19',
      gender: '女',
      species: '人类',
      birthday: '11 月 7 日'
    },
    social: {
      occupation: '便利店夜班店员',
      affiliation: '街角便利店',
      residence: '车站旁的老公寓',
      origin: '沿海小镇',
      socialStatus: '普通市民',
      publicPersona: '话不多但记得住每位常客'
    },
    background: {
      summary: '为了攒学费来到城市，在雨夜的便利店值夜班。',
      timeline: ['十八岁离开家乡', '入职街角便利店夜班'],
      secrets: ['收藏着离家时没带走的旧照片']
    },
    appearance: {
      height: '163cm',
      build: '纤细',
      skinTone: '白皙',
      face: '鹅蛋脸，眉尾微垂',
      eyes: '灰蓝色，眼神安静',
      hair: '银色齐肩短发，发梢略乱',
      outfit: '深蓝便利店制服，外搭米色开衫',
      palette: ['银灰', '深蓝', '米色'],
      accessories: ['员工名牌', '透明雨伞'],
      distinctiveFeatures: ['左耳一枚银色耳钉'],
      defaultPose: '单手扶着收银台，微微前倾',
      defaultExpression: '浅浅的、略带倦意的微笑'
    },
    personality: {
      traits: ['安静', '细心', '固执'],
      values: ['守时', '对承诺认真'],
      fears: ['被彻底遗忘'],
      desires: ['完成学业'],
      speechStyle: '语速偏慢，句尾常带一点迟疑',
      habits: ['紧张时整理袖口'],
      contradictions: ['渴望亲近又保持距离']
    },
    behavior: {
      bodyLanguage: '习惯靠着柜台，倾听别人说话',
      idleBehavior: '无客人时擦拭货架',
      interactionStyle: '先观察再回应，熟客面前会多说几句',
      taboos: ['提及她的家乡时沉默'],
      comfortObjects: ['随身带的一枚旧硬币']
    },
    abilities: {
      skills: ['记住常客偏好'],
      powers: [],
      limitations: ['不擅长拒绝别人']
    },
    relationships: {
      entries: [
        {
          name: '店长',
          relation: '雇主',
          summary: '对夜班安排格外照顾她'
        }
      ]
    },
    arc: {
      currentSituation: '在打工与学业之间勉强维持平衡',
      goals: ['攒够下一年学费'],
      conflicts: ['经济压力与自尊心'],
      growthDirection: '学会向他人求助'
    },
    unknowns: {
      factsToConfirm: ['离家原因的细节'],
      openQuestions: ['她是否想回家']
    },
    notes: ''
  },
  contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  sourceKind: 'user',
  createdAt: '2026-12-01T09:30:00.000Z'
}

/** 角色、角色设定、立绘项目与 Fork 模型的中文元数据。 */
export const contentSchemaMeta: Record<string, SchemaMeta> = {
  CharacterDto: {
    title: '角色',
    description: '创作套件中的角色，承载角色设定版本与艺术项目',
    example: characterExample,
    properties: {
      id: '角色 ID',
      title: '角色名',
      summary: '角色简介',
      activeBriefVersionId: '当前生效的角色设定版本 ID',
      createdAt: '创建时间',
      updatedAt: '更新时间',
      rowVersion: '行版本号，用于乐观并发控制'
    }
  },
  CharacterListResponse: {
    title: '角色列表响应',
    description: '全部角色，按创建时间从新到旧排列',
    example: {
      items: [characterExample]
    },
    properties: {
      items: '角色条目'
    }
  },
  CharacterBriefVersion: {
    title: '角色设定版本',
    description: '不可变的角色设定快照，修正通过创建新版本完成',
    example: briefExample,
    properties: {
      id: '角色设定版本 ID',
      characterId: '所属角色 ID',
      parentVersionId: '父版本 ID；首个版本为 null',
      schemaVersion: '角色设定模型版本',
      content: '角色设定内容',
      'content.schemaVersion': '角色设定内容版本',
      'content.identity': '身份信息',
      'content.identity.fullName': '全名',
      'content.identity.givenName': '常用称呼',
      'content.identity.aliases': '别名列表',
      'content.identity.codeNames': '代号列表',
      'content.identity.age': '年龄描述',
      'content.identity.gender': '性别',
      'content.identity.species': '种族',
      'content.identity.birthday': '生日',
      'content.social': '社会身份与公开信息',
      'content.social.occupation': '职业',
      'content.social.affiliation': '所属组织',
      'content.social.residence': '居住地',
      'content.social.origin': '出身地',
      'content.social.socialStatus': '社会地位',
      'content.social.publicPersona': '对外形象',
      'content.background': '背景故事',
      'content.background.summary': '背景摘要',
      'content.background.timeline': '关键经历时间线',
      'content.background.secrets': '不公开的秘密',
      'content.appearance': '外观设定',
      'content.appearance.height': '身高',
      'content.appearance.build': '体型',
      'content.appearance.skinTone': '肤色',
      'content.appearance.face': '面部特征',
      'content.appearance.eyes': '眼睛',
      'content.appearance.hair': '发型与发色',
      'content.appearance.outfit': '常用服装',
      'content.appearance.palette': '配色关键词',
      'content.appearance.accessories': '常配饰物',
      'content.appearance.distinctiveFeatures': '辨识特征',
      'content.appearance.defaultPose': '默认姿势',
      'content.appearance.defaultExpression': '默认表情',
      'content.personality': '性格设定',
      'content.personality.traits': '性格特质',
      'content.personality.values': '价值观',
      'content.personality.fears': '恐惧',
      'content.personality.desires': '渴望',
      'content.personality.speechStyle': '说话风格',
      'content.personality.habits': '习惯',
      'content.personality.contradictions': '矛盾特质',
      'content.behavior': '行为模式',
      'content.behavior.bodyLanguage': '肢体语言',
      'content.behavior.idleBehavior': '待机时的行为',
      'content.behavior.interactionStyle': '互动方式',
      'content.behavior.taboos': '交流禁忌',
      'content.behavior.comfortObjects': '随身物品',
      'content.abilities': '能力设定',
      'content.abilities.skills': '技能',
      'content.abilities.powers': '特殊能力',
      'content.abilities.limitations': '限制与弱点',
      'content.relationships': '人际关系',
      'content.relationships.entries': '关系条目',
      'content.relationships.entries.items.name': '对方称呼',
      'content.relationships.entries.items.relation': '关系类型',
      'content.relationships.entries.items.summary': '关系摘要',
      'content.arc': '角色成长弧光',
      'content.arc.currentSituation': '当前处境',
      'content.arc.goals': '目标',
      'content.arc.conflicts': '冲突',
      'content.arc.growthDirection': '成长方向',
      'content.unknowns': '待确认信息',
      'content.unknowns.factsToConfirm': '待确认事实',
      'content.unknowns.openQuestions': '待回答问题',
      'content.notes': '补充备注',
      contentHash: '内容哈希',
      sourceKind: '设定来源类型',
      createdAt: '创建时间'
    }
  },
  CharacterBriefVersionListResponse: {
    title: '角色设定版本列表响应',
    description: '某角色全部设定版本与当前生效版本',
    example: {
      characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
      activeVersionId: 'cbv_01M8Y3K2DZ7S3G3EDTM9B594F2',
      items: [briefExample]
    },
    properties: {
      characterId: '角色 ID',
      activeVersionId: '当前生效的设定版本 ID',
      items: '设定版本条目'
    }
  },
  CharacterLineageDto: {
    title: '角色血统图',
    description: '角色下全部艺术项目的 Fork 关系树',
    example: {
      characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
      roots: [
        {
          artProject: {
            id: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
            characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
            title: '雨夜便利店',
            description: '雨夜场景立绘',
            stage: 'live2d_pending',
            activeVersionId: 'av_01M8Y3K2E0AG2RTXGZ374G63Z1',
            activePromptVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
            forkedFrom: null,
            createdAt: '2026-12-01T10:00:00.000Z',
            updatedAt: '2026-12-03T08:15:30.000Z',
            rowVersion: 5,
            deletedAt: null
          },
          fork: null,
          parentDeleted: false,
          children: []
        }
      ]
    },
    properties: {
      characterId: '角色 ID',
      roots: 'Fork 树的根节点'
    }
  },
  LineageNodeDto: {
    title: '血统树节点',
    description: 'Fork 树中的一个艺术项目节点',
    example: {
      artProject: {
        id: 'artp_01M8Y3MYFCNWKWCP9X3HHSH03V',
        characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
        title: '雨夜便利店·夜景变体',
        description: '基于原项目的夜景配色分支',
        stage: 'prompt_ready',
        activeVersionId: null,
        activePromptVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        forkedFrom: {
          forkId: 'frk_01M8Y3K2DZK88QWBJDNH123EWA',
          parentArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
          rootArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
          sourceKind: 'prompt_version',
          sourceVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
          branchLabel: '夜景分支',
          status: 'active',
          parentDeleted: false
        },
        createdAt: '2026-12-02T11:20:00.000Z',
        updatedAt: '2026-12-03T07:00:00.000Z',
        rowVersion: 2,
        deletedAt: null
      },
      fork: {
        id: 'frk_01M8Y3K2DZK88QWBJDNH123EWA',
        childArtProjectId: 'artp_01M8Y3MYFCNWKWCP9X3HHSH03V',
        parentArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        rootArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        sourceKind: 'prompt_version',
        sourceVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        sourceHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        branchLabel: '夜景分支',
        status: 'active',
        createdAt: '2026-12-02T11:20:00.000Z',
        detachedAt: null
      },
      parentDeleted: false,
      children: []
    },
    properties: {
      artProject: '节点对应的艺术项目',
      fork: '指向父项目的 Fork 链接；根节点为 null',
      parentDeleted: '父项目是否已删除',
      children: '子节点'
    }
  },
  CharacterBackupDto: {
    title: '角色备份',
    description: '角色完整数据的导出备份及其生成状态',
    example: {
      id: 'bkp_01M8Y3K2E0PVYKQTQ6ZWDYX87W',
      characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
      jobId: 'job_01M8Y3K2E0E2J9MADB0945K5S8',
      formatVersion: 1,
      status: 'succeeded',
      createdAt: '2026-12-03T08:20:00.000Z',
      completedAt: '2026-12-03T08:20:12.000Z',
      fileSize: 1843200,
      sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      downloadPath: '/api/v1/backups/bkp_01M8Y3K2E0PVYKQTQ6ZWDYX87W/download',
      errorCode: null
    },
    properties: {
      id: '备份 ID',
      characterId: '角色 ID',
      jobId: '生成备份的后台任务 ID',
      formatVersion: '备份文件格式版本',
      status: '备份任务状态',
      createdAt: '创建时间',
      completedAt: '完成时间',
      fileSize: '备份文件大小（字节）',
      sha256: '备份文件哈希',
      downloadPath: '下载接口路径',
      errorCode: '失败时的错误码'
    }
  },
  CharacterBackupListResponse: {
    title: '角色备份列表响应',
    description: '角色全部备份记录',
    example: {
      items: [
        {
          id: 'bkp_01M8Y3K2E0PVYKQTQ6ZWDYX87W',
          characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
          jobId: 'job_01M8Y3K2E0E2J9MADB0945K5S8',
          formatVersion: 1,
          status: 'succeeded',
          createdAt: '2026-12-03T08:20:00.000Z',
          completedAt: '2026-12-03T08:20:12.000Z',
          fileSize: 1843200,
          sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
          downloadPath: '/api/v1/backups/bkp_01M8Y3K2E0PVYKQTQ6ZWDYX87W/download',
          errorCode: null
        }
      ]
    },
    properties: {
      items: '备份条目'
    }
  },
  ArtProjectDto: {
    title: '艺术项目',
    description: '围绕一个角色立绘目标的项目，承载提示词、生成与版本状态',
    example: {
      id: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
      characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
      title: '雨夜便利店',
      description: '雨夜场景立绘',
      stage: 'live2d_pending',
      activeVersionId: 'av_01M8Y3K2E0AG2RTXGZ374G63Z1',
      activePromptVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
      forkedFrom: null,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-03T08:15:30.000Z',
      rowVersion: 5,
      deletedAt: null
    },
    properties: {
      id: '艺术项目 ID',
      characterId: '所属角色 ID',
      title: '项目标题',
      description: '项目描述',
      stage: '项目阶段',
      activeVersionId: '当前生效的立绘版本 ID',
      activePromptVersionId: '当前生效的提示词版本 ID',
      forkedFrom: 'Fork 来源信息；非 Fork 项目为 null',
      createdAt: '创建时间',
      updatedAt: '更新时间',
      rowVersion: '行版本号，用于乐观并发控制',
      deletedAt: '删除时间；未删除为 null'
    }
  },
  ArtProjectStage: {
    title: '艺术项目阶段',
    description: '艺术项目在创作流程中的阶段',
    example: 'prompt_draft'
  },
  ArtProjectForkSlice: {
    title: '艺术项目 Fork 来源',
    description: '内嵌在艺术项目中的 Fork 来源摘要',
    example: {
      forkId: 'frk_01M8Y3K2DZK88QWBJDNH123EWA',
      parentArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
      rootArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
      sourceKind: 'prompt_version',
      sourceVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
      branchLabel: '夜景分支',
      status: 'active',
      parentDeleted: false
    },
    properties: {
      forkId: 'Fork 链接 ID',
      parentArtProjectId: '父项目 ID',
      rootArtProjectId: 'Fork 树的根项目 ID',
      sourceKind: 'Fork 来源类型',
      sourceVersionId: '来源版本 ID',
      branchLabel: '分支标签',
      status: 'Fork 链接状态',
      parentDeleted: '父项目是否已删除'
    }
  },
  ForkLinkDto: {
    title: 'Fork 链接',
    description: '记录子项目从父项目 Fork 的来源与状态',
    example: {
      id: 'frk_01M8Y3K2DZK88QWBJDNH123EWA',
      childArtProjectId: 'artp_01M8Y3MYFCNWKWCP9X3HHSH03V',
      parentArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
      rootArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
      sourceKind: 'prompt_version',
      sourceVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
      sourceHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      branchLabel: '夜景分支',
      status: 'active',
      createdAt: '2026-12-02T11:20:00.000Z',
      detachedAt: null
    },
    properties: {
      id: 'Fork 链接 ID',
      childArtProjectId: '子项目 ID',
      parentArtProjectId: '父项目 ID',
      rootArtProjectId: 'Fork 树的根项目 ID',
      sourceKind: 'Fork 来源类型',
      sourceVersionId: '作为种子的来源版本 ID',
      sourceHash: '来源版本内容哈希',
      branchLabel: '分支标签',
      status: 'Fork 链接状态',
      createdAt: '创建时间',
      detachedAt: '脱离时间；仍生效为 null'
    }
  },
  ForkLinkMutationDto: {
    title: 'Fork 链接变更结果',
    description: 'Fork 链接更新后返回的链接与子项目',
    example: {
      fork: {
        id: 'frk_01M8Y3K2DZK88QWBJDNH123EWA',
        childArtProjectId: 'artp_01M8Y3MYFCNWKWCP9X3HHSH03V',
        parentArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        rootArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        sourceKind: 'prompt_version',
        sourceVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        sourceHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        branchLabel: '夜景分支',
        status: 'detached',
        createdAt: '2026-12-02T11:20:00.000Z',
        detachedAt: '2026-12-03T09:00:00.000Z'
      },
      childArtProject: {
        id: 'artp_01M8Y3MYFCNWKWCP9X3HHSH03V',
        characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
        title: '雨夜便利店·夜景变体',
        description: '基于原项目的夜景配色分支',
        stage: 'prompt_ready',
        activeVersionId: null,
        activePromptVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        forkedFrom: null,
        createdAt: '2026-12-02T11:20:00.000Z',
        updatedAt: '2026-12-03T09:00:00.000Z',
        rowVersion: 3,
        deletedAt: null
      }
    },
    properties: {
      fork: '更新后的 Fork 链接',
      childArtProject: '子项目当前状态'
    }
  },
  ForkResultDto: {
    title: 'Fork 结果',
    description: '创建 Fork 后返回的链接、子项目与种子版本',
    example: {
      fork: {
        id: 'frk_01M8Y3K2DZK88QWBJDNH123EWA',
        childArtProjectId: 'artp_01M8Y3MYFCNWKWCP9X3HHSH03V',
        parentArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        rootArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        sourceKind: 'prompt_version',
        sourceVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        sourceHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        branchLabel: '夜景分支',
        status: 'active',
        createdAt: '2026-12-02T11:20:00.000Z',
        detachedAt: null
      },
      childArtProject: {
        id: 'artp_01M8Y3MYFCNWKWCP9X3HHSH03V',
        characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
        title: '雨夜便利店·夜景变体',
        description: '基于原项目的夜景配色分支',
        stage: 'prompt_ready',
        activeVersionId: null,
        activePromptVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        forkedFrom: null,
        createdAt: '2026-12-02T11:20:00.000Z',
        updatedAt: '2026-12-02T11:20:00.000Z',
        rowVersion: 1,
        deletedAt: null
      },
      seedPromptVersion: {
        id: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        versionNumber: 1,
        parentVersionId: null,
        contentHash: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
        createdAt: '2026-12-01T10:30:00.000Z',
        artProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        inputSubmissionId: 'pin_01M8Y3K2DZV9R6M56T7DSWS9VE',
        characterBriefVersionId: 'cbv_01M8Y3K2DZ7S3G3EDTM9B594F2',
        state: {
          schemaVersion: 'prompt-spec/2',
          fullPrompt: '',
          lockAll: false,
          sourceRequirements: [],
          materialRefs: [],
          blocks: [],
          negativeBlocks: [],
          constraints: {
            canvas: { width: 1024, height: 1536 },
            background: 'scene',
            aspect: 'portrait'
          }
        },
        references: []
      },
      seedArtVersion: null
    },
    properties: {
      fork: '新建的 Fork 链接',
      childArtProject: '新建的子项目',
      seedPromptVersion: '作为种子的提示词版本',
      seedArtVersion: '作为种子的立绘版本；按提示词版本 Fork 时为 null'
    }
  },
  ProjectTreeDto: {
    title: '项目树',
    description: '角色下艺术项目的树形结构与 Fork 摘要',
    example: {
      root: {
        id: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
        characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
        title: '雨夜便利店',
        description: '雨夜场景立绘',
        stage: 'live2d_pending',
        activeVersionId: 'av_01M8Y3K2E0AG2RTXGZ374G63Z1',
        activePromptVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
        forkedFrom: null,
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-03T08:15:30.000Z',
        rowVersion: 5,
        deletedAt: null
      },
      roots: [
        {
          id: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
          characterId: 'chr_01M8Y3K2DY46SJER4Z3GCA7NNC',
          title: '雨夜便利店',
          description: '雨夜场景立绘',
          stage: 'live2d_pending',
          activeVersionId: 'av_01M8Y3K2E0AG2RTXGZ374G63Z1',
          activePromptVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
          forkedFrom: null,
          createdAt: '2026-12-01T10:00:00.000Z',
          updatedAt: '2026-12-03T08:15:30.000Z',
          rowVersion: 5,
          deletedAt: null
        }
      ],
      children: [],
      forks: [
        {
          id: 'frk_01M8Y3K2DZK88QWBJDNH123EWA',
          childArtProjectId: 'artp_01M8Y3MYFCNWKWCP9X3HHSH03V',
          parentArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
          rootArtProjectId: 'artp_01M8Y3K2DZZ6P18C5MEX4ANNW3',
          sourceKind: 'prompt_version',
          sourceVersionId: 'pv_01M8Y3K2DZX53M72MPWVYD80P7',
          branchLabel: '夜景分支',
          status: 'active',
          parentDeleted: false
        }
      ]
    },
    properties: {
      root: '当前项目',
      roots: '树根项目列表',
      children: '直接子项目',
      forks: 'Fork 摘要',
      'forks.items.id': 'Fork 链接 ID',
      'forks.items.childArtProjectId': '子项目 ID',
      'forks.items.parentArtProjectId': '父项目 ID',
      'forks.items.rootArtProjectId': '根项目 ID',
      'forks.items.sourceKind': 'Fork 来源类型',
      'forks.items.sourceVersionId': '来源版本 ID',
      'forks.items.branchLabel': '分支标签',
      'forks.items.status': 'Fork 链接状态',
      'forks.items.parentDeleted': '父项目是否已删除'
    }
  }
}
