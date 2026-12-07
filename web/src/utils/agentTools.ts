// 通用「AI 动作层」。
//
// 设计前提：本项目有两条对话通道——OpenAI 兼容的 /chat/stream 与 DSH 的 /api-expand/run，
// 后者只收一个 prompt 字符串，拿不到 tools 字段。所以这里不依赖 function calling，
// 改用「模型输出一段结构化 JSON」的协议：
//   - 读动作（list / get）由前端立即执行，把真实数据回填给模型，最多三轮；
//   - 写动作（actions）不直接落库，先生成待确认卡片，用户点应用才写。
//
// 这样任何能稳定输出 JSON 的模型都能改数据，且模型永远碰不到数据库。
import { api } from '../api/client'
import type { CardTemplate, ChapterMeta, Character, ItemBasic, Note, OutlineItem, Project } from '../api/types'
import { resolveDebutIndex } from './characterContext'

// 模型提出的一条待确认改动。resource 只允许下面 FIELD_LABELS 里出现过的键，
// 其余一律在 sanitizeFields 阶段丢弃——模型永远碰不到数据库，只能描述想改什么。
export interface AgentAction {
  resource: string
  action: 'create' | 'update' | 'delete'
  id?: string
  parentId?: string | null
  fields: Record<string, string>
}

export interface WorkspaceSnapshot {
  projectId: string
  project: Project | null
  outlines: OutlineItem[]
  chapters: ChapterMeta[]
  characters: Character[]
  items: ItemBasic[]
  templates: CardTemplate[]
  notes: Note[]
}

export interface ReadCall {
  tool: 'list' | 'get'
  resource: string
  id?: string
  query?: string
}

const FIELD_LABELS: Record<string, Record<string, string>> = {
  character: {
    name: '姓名',
    alias: '别名',
    role: '定位',
    gender: '性别',
    age: '年龄',
    debut: '登场',
    debutChapterId: '登场章节',
    appearance: '外貌',
    background: '背景',
    relations: '关系',
    goal: '目标',
    notes: '备注'
  },
  character_stage: {
    name: '阶段名',
    period: '时期',
    traits: '性格',
    inner: '内心动机',
    behavior: '行为表现',
    speech: '语言习惯',
    event: '关键事件'
  },
  outline: { title: '标题', content: '内容' },
  chapter: { title: '标题', summary: '章节大纲', status: '状态' },
  item: {
    name: '名称',
    category: '分类',
    rarity: '稀有度',
    origin: '来源',
    reason: '存在理由',
    debut: '登场',
    background: '背景',
    notes: '备注',
    status: '状态',
    currentHolder: '当前持有者',
    destroyedBy: '毁于'
  },
  card_field: { label: '字段名', fieldType: '类型', unit: '单位', options: '选项' },
  card_template: { name: '名称', description: '说明' },
  project: { description: '简介', styleGuide: '写作风格' },
  note: { title: '标题', content: '内容' }
}

const RESOURCE_LABELS: Record<string, string> = {
  character: '角色',
  character_stage: '角色阶段',
  outline: '大纲',
  chapter: '章节',
  item: '物品',
  card_field: '模板字段',
  card_template: '属性卡模板',
  project: '作品',
  note: '记事'
}

const FIELD_TYPES = new Set(['text', 'number', 'select', 'textarea', 'date'])
const CHAPTER_STATUS = new Set(['outline', 'writing', 'done'])
// 支持删除的对象类型（与 applyAction 的 delete 分支保持一致）
const DELETABLE = new Set(['character', 'character_stage', 'outline', 'chapter', 'item', 'note', 'card_field'])

export const AGENT_PROTOCOL = [
  '【可编辑对象】',
  '你可以直接修改这部作品的数据。所有写入都会先变成「待确认」卡片，作者点应用后才真正生效。',
  '',
  'resource 取值与可改字段（不在列表里的字段一律不允许）：',
  '- character：name、alias、role、gender、age、debut、debutChapterId、appearance、background、relations、goal、notes',
  '- character_stage：name、period、traits、inner、behavior、speech、event',
  '- outline：title、content',
  '- chapter：title、summary、status（outline / writing / done）',
  '- item：name、category、rarity、origin、reason、debut、background、notes、status、currentHolder、destroyedBy',
  '- card_field：label、fieldType（text / number / select / textarea / date）、unit、options',
  '- card_template：name、description',
  '- project：description、styleGuide',
  '- note：title、content',
  '',
  '【输出格式】需要改数据时，在回复末尾输出且仅输出一个 json 代码块：',
  '```json',
  '{"reply":"一句话说明改了什么","actions":[{"resource":"character","id":"c_xxx","fields":{"goal":"新的目标"}}]}',
  '```',
  '规则：',
  '1. 只改作者明确要求、或上下文里明显需要同步的内容，不要顺手改别的；',
  '2. 改已有对象必须带 id，id 只能来自【对象索引】或读取工具返回；',
  '3. 新建对象不要带 id：新大纲用 parentId 指定上级（不加则为顶层），新字段用 parentId 指定 templateId，新物品/角色/章节/记事不需要 parentId；',
  '4. fields 只放真正要改的字段，不要回填没变的内容，也不要放空字符串去清空字段；',
  '4a. debutChapterId 必须填【对象索引】「章节」清单里的章节 id；只有清空登场章节时例外——把 debutChapterId 设为空字符串 "" 表示「暂不进入任何章节」；',
  '5. 需要看完整内容时，先只用读取工具，不要凭猜测改写：',
  '```json',
  '{"tool":"get","resource":"outline","id":"o_xxx"}',
  '```',
  '或',
  '```json',
  '{"tool":"list","resource":"character","query":"吕布"}',
  '```',
  '6. 删除对象用 action:"delete"，只需 resource 和 id，删除角色/物品/大纲/记事/章节/角色阶段/属性卡字段都支持（会先出待确认卡片）：',
  '```json',
  '{"reply":"删掉这个角色","actions":[{"resource":"character","id":"c_xxx","action":"delete"}]}',
  '```',
  '删除章节会连带删除该章正文，删角色会连带删除其阶段、技能等，都不可恢复，只在作者明确要求时使用；',
  '7. 不需要改数据时正常聊天，不要输出任何代码块。'
].join('\n')

export function snapshotOf(source: {
  projectId: string
  project: Project | null
  outlines: OutlineItem[]
  chapters: ChapterMeta[]
  characters: Character[]
  items: ItemBasic[]
  templates: CardTemplate[]
  notes: Note[]
}): WorkspaceSnapshot {
  return {
    projectId: source.projectId,
    project: source.project,
    outlines: source.outlines,
    chapters: source.chapters,
    characters: source.characters,
    items: source.items,
    templates: source.templates,
    notes: source.notes
  }
}

function preview(text: string | null | undefined, size = 46): string {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!value) return ''
  return value.length > size ? `${value.slice(0, size)}…` : value
}

function outlineDepth(snap: WorkspaceSnapshot, item: OutlineItem): number {
  let depth = 0
  let current = item
  const seen = new Set<string>()
  while (current.parentId && depth < 6 && !seen.has(current.id)) {
    seen.add(current.id)
    const parent = snap.outlines.find((entry) => entry.id === current.parentId)
    if (!parent) break
    current = parent
    depth += 1
  }
  return depth
}

// 对象索引：只给 id + 名称 + 少量提示，够模型定位，长内容让模型自己用 get 读。
// 传入当前章节时，会按登场章节把「本章未登场」的角色标注出来，避免模型在正文里让所有角色一起出场。
export function buildObjectIndex(
  snap: WorkspaceSnapshot,
  limit = 7000,
  options: { chapters?: ChapterMeta[]; chapterId?: string | null } = {}
): string {
  if (!snap.projectId) return ''
  const lines: string[] = []

  const chapters = options.chapters ?? []
  const chapterId = options.chapterId ?? null
  const positions = new Map(chapters.map((chapter, index) => [chapter.id, index]))
  const chapterIndex = chapterId && positions.has(chapterId) ? (positions.get(chapterId) as number) : -1

  if (snap.characters.length) {
    lines.push(`角色（${snap.characters.length}）：`)
    for (const character of snap.characters) {
      const stage = character.stages.find((entry) => entry.isCurrent) ?? character.stages[0]
      const parts = [character.name || '未命名', character.role]
      if (stage) parts.push(`当前阶段：${stage.name}`)
      if (character.goal) parts.push(`目标：${preview(character.goal, 20)}`)
      // 明确标注本章未登场，写正文时不得让这些人出场
      if (chapterIndex >= 0) {
        const debutIndex = resolveDebutIndex(chapters, character)
        const debuted = debutIndex !== null && chapterIndex >= debutIndex
        if (!debuted) parts.push('本章未登场（写正文时不得出场）')
      }
      lines.push(`- ${character.id} ${parts.filter(Boolean).join(' ｜ ')}`)
    }
    if (chapterIndex >= 0) {
      lines.push('（角色是否出场以「登场章节」为准；上面标了「本章未登场」的角色，这一章的正文里不得出现、不得说话、不得被提及。）')
    }
  }

  if (snap.outlines.length) {
    lines.push(`大纲（${snap.outlines.length}）：`)
    for (const item of snap.outlines) {
      const indent = '  '.repeat(outlineDepth(snap, item))
      const size = item.content ? `${item.content.length} 字` : '空'
      lines.push(`- ${indent}${item.id} ${item.title || '未命名'} ｜ ${size}`)
    }
  }

  if (snap.chapters.length) {
    lines.push(`章节（${snap.chapters.length}）：`)
    for (const chapter of snap.chapters) {
      const parts = [chapter.title || '未命名', chapter.status]
      if (chapter.summary) parts.push(`大纲：${preview(chapter.summary, 18)}`)
      lines.push(`- ${chapter.id} ${parts.join(' ｜ ')}`)
    }
  }

  if (snap.items.length) {
    lines.push(`物品（${snap.items.length}）：`)
    for (const item of snap.items) {
      const parts = [item.name || '未命名', item.category, item.currentHolder ? `持有：${item.currentHolder}` : '']
      lines.push(`- ${item.id} ${parts.filter(Boolean).join(' ｜ ')}`)
    }
  }

  if (snap.templates.length) {
    lines.push(`属性卡模板（${snap.templates.length}）：`)
    for (const template of snap.templates) {
      const fields = template.fields.map((field) => `${field.label}(${field.fieldType})`).join('、')
      lines.push(`- ${template.id} ${template.name || '未命名'} ｜ 字段：${fields || '无'}`)
      for (const field of template.fields) lines.push(`  - ${field.id} ${field.label}(${field.fieldType})`)
    }
  }

  if (snap.notes.length) {
    lines.push(`记事（${snap.notes.length}）：`)
    for (const note of snap.notes) lines.push(`- ${note.id} ${note.title || '未命名'}`)
  }

  let text = lines.join('\n')
  if (text.length > limit) {
    text = `${text.slice(0, limit)}\n……（索引过长已截断，未列出的对象请先用 list 工具检索）`
  }
  return `【对象索引】（只能操作下列 id）\n${text}`
}

interface Located {
  name: string
  values: Record<string, string>
  parentName?: string
}

export function locate(snap: WorkspaceSnapshot, resource: string, id: string): Located | null {
  if (resource === 'character') {
    const character = snap.characters.find((entry) => entry.id === id)
    if (!character) return null
    return { name: character.name || '未命名角色', values: characterValues(character) }
  }
  if (resource === 'character_stage') {
    for (const character of snap.characters) {
      const stage = character.stages.find((entry) => entry.id === id)
      if (!stage) continue
      return { name: `${character.name || '未命名'} · ${stage.name || '未命名阶段'}`, values: stageValues(stage) }
    }
    return null
  }
  if (resource === 'outline') {
    const item = snap.outlines.find((entry) => entry.id === id)
    if (!item) return null
    const parent = item.parentId ? snap.outlines.find((entry) => entry.id === item.parentId) : null
    return {
      name: item.title || '未命名大纲',
      values: { title: item.title ?? '', content: item.content ?? '' },
      parentName: parent?.title
    }
  }
  if (resource === 'chapter') {
    const chapter = snap.chapters.find((entry) => entry.id === id)
    if (!chapter) return null
    return {
      name: chapter.title || '未命名章节',
      values: { title: chapter.title ?? '', summary: chapter.summary ?? '', status: chapter.status ?? '' }
    }
  }
  if (resource === 'item') {
    const item = snap.items.find((entry) => entry.id === id)
    if (!item) return null
    return { name: item.name || '未命名物品', values: itemValues(item) }
  }
  if (resource === 'card_field') {
    for (const template of snap.templates) {
      const field = template.fields.find((entry) => entry.id === id)
      if (!field) continue
      return {
        name: `${template.name || '未命名模板'} · ${field.label || '未命名字段'}`,
        values: {
          label: field.label ?? '',
          fieldType: field.fieldType ?? '',
          unit: field.unit ?? '',
          options: field.options ?? ''
        },
        parentName: template.name
      }
    }
    return null
  }
  if (resource === 'card_template') {
    const template = snap.templates.find((entry) => entry.id === id)
    if (!template) return null
    return { name: template.name || '未命名模板', values: { name: template.name ?? '', description: template.description ?? '' } }
  }
  if (resource === 'project') {
    if (!snap.project) return null
    return {
      name: snap.project.name || '当前作品',
      values: { description: snap.project.description ?? '', styleGuide: snap.project.styleGuide ?? '' }
    }
  }
  if (resource === 'note') {
    const note = snap.notes.find((entry) => entry.id === id)
    if (!note) return null
    return { name: note.title || '未命名记事', values: { title: note.title ?? '', content: note.content ?? '' } }
  }
  return null
}

function characterValues(character: Character): Record<string, string> {
  return {
    name: character.name ?? '',
    alias: character.alias ?? '',
    role: character.role ?? '',
    gender: character.gender ?? '',
    age: character.age ?? '',
    debut: character.debut ?? '',
    debutChapterId: character.debutChapterId ?? '',
    appearance: character.appearance ?? '',
    background: character.background ?? '',
    relations: character.relations ?? '',
    goal: character.goal ?? '',
    notes: character.notes ?? ''
  }
}

function stageValues(stage: Character['stages'][number]): Record<string, string> {
  return {
    name: stage.name ?? '',
    period: stage.period ?? '',
    traits: stage.traits ?? '',
    inner: stage.inner ?? '',
    behavior: stage.behavior ?? '',
    speech: stage.speech ?? '',
    event: stage.event ?? ''
  }
}

function itemValues(item: ItemBasic): Record<string, string> {
  return {
    name: item.name ?? '',
    category: item.category ?? '',
    rarity: item.rarity ?? '',
    origin: item.origin ?? '',
    reason: item.reason ?? '',
    debut: item.debut ?? '',
    background: item.background ?? '',
    notes: item.notes ?? '',
    status: item.status ?? '',
    currentHolder: item.currentHolder ?? '',
    destroyedBy: item.destroyedBy ?? ''
  }
}

export interface ActionRow {
  label: string
  before: string
  after: string
  changed: boolean
}

export interface ActionView {
  index: number
  action: AgentAction
  resourceLabel: string
  targetName: string
  isCreate: boolean
  isDelete: boolean
  rows: ActionRow[]
  error?: string
}

export function describeActions(snap: WorkspaceSnapshot, actions: AgentAction[]): ActionView[] {
  return actions.map((action, index) => {
    const resourceLabel = RESOURCE_LABELS[action.resource] ?? action.resource
    const labels = FIELD_LABELS[action.resource]
    if (!labels) {
      return { index, action, resourceLabel, targetName: '', isCreate: false, isDelete: false, rows: [], error: `不支持的对象类型：${action.resource}` }
    }
    const isDelete = action.action === 'delete'
    const isCreate = !isDelete && (action.action === 'create' || !action.id)
    const located = action.id ? locate(snap, action.resource, action.id) : null
    if (isDelete) {
      if (!DELETABLE.has(action.resource)) {
        return { index, action, resourceLabel, targetName: action.id ?? '', isCreate: false, isDelete: true, rows: [], error: `${resourceLabel}暂不支持在对话里删除` }
      }
      if (!located) {
        return {
          index,
          action,
          resourceLabel,
          targetName: action.id ?? '',
          isCreate: false,
          isDelete: true,
          rows: [],
          error: '找不到这个对象，可能已被删除，或 id 不在当前作品里'
        }
      }
      return { index, action, resourceLabel, targetName: located.name, isCreate: false, isDelete: true, rows: [] }
    }
    if (!isCreate && !located) {
      return {
        index,
        action,
        resourceLabel,
        targetName: action.id ?? '',
        isCreate: false,
        isDelete: false,
        rows: [],
        error: '找不到这个对象，可能已被删除，或 id 不在当前作品里'
      }
    }
    const fields = sanitizeFields(action)
    // 登场章节 id 必须在当前作品的章节清单里，否则按章解析会失效
    if ('debutChapterId' in fields && fields.debutChapterId) {
      const chapterId = fields.debutChapterId
      if (!snap.chapters.some((chapter) => chapter.id === chapterId)) {
        return {
          index,
          action,
          resourceLabel,
          targetName: located?.name ?? action.id ?? '',
          isCreate: false,
          isDelete: false,
          rows: [],
          error: '登场章节 id 不在当前作品里，请从【对象索引】的章节清单里挑一个'
        }
      }
    }
    const rows: ActionRow[] = Object.entries(fields).map(([key, value]) => {
      const before = located?.values[key] ?? ''
      return {
        label: labels[key] ?? key,
        before,
        after: value,
        changed: isCreate || before !== value
      }
    })
    const targetName = isCreate
      ? (fields.name || fields.title || fields.label || `新${resourceLabel}`)
      : (located?.name ?? action.id ?? '')
    return { index, action, resourceLabel, targetName, isCreate, isDelete: false, rows }
  })
}

export function sanitizeFields(action: AgentAction): Record<string, string> {
  const labels = FIELD_LABELS[action.resource]
  const output: Record<string, string> = {}
  if (!labels) return output
  for (const [key, raw] of Object.entries(action.fields ?? {})) {
    if (!(key in labels)) continue
    if (typeof raw !== 'string') continue
    const value = raw.slice(0, 12000)
    // debutChapterId 允许空字符串：代表「暂不进入任何章节」
    if (key === 'debutChapterId' || value.trim()) output[key] = value
  }
  if (action.resource === 'chapter' && output.status && !CHAPTER_STATUS.has(output.status.trim())) {
    delete output.status
  }
  if (action.resource === 'card_field' && output.fieldType && !FIELD_TYPES.has(output.fieldType.trim())) {
    delete output.fieldType
  }
  return output
}

// 读动作：立即执行，结果直接回填给模型
export async function executeRead(call: ReadCall, snap: WorkspaceSnapshot): Promise<string> {
  const resource = String(call.resource ?? '').trim()
  if (!FIELD_LABELS[resource]) return `错误：未知的对象类型 ${resource}`

  if (call.tool === 'get') {
    const id = String(call.id ?? '').trim()
    if (!id) return '错误：get 需要 id'
    let located = locate(snap, resource, id)
    if (!located && (resource === 'character' || resource === 'item')) {
      try {
        if (resource === 'character') {
          const fresh = await api.getCharacter(id)
          located = { name: fresh.name || '未命名角色', values: characterValues(fresh) }
        } else {
          const fresh = await api.getItem(id)
          located = { name: fresh.name || '未命名物品', values: itemValues(fresh) }
        }
      } catch {
        /* 落到下面的 not found */
      }
    }
    if (!located) return `错误：没找到 ${RESOURCE_LABELS[resource]} ${id}，请用 list 重新确认 id`
    const body = Object.entries(located.values)
      .map(([key, value]) => `${FIELD_LABELS[resource][key] ?? key}：${value || '（空）'}`)
      .join('\n')
    return `${RESOURCE_LABELS[resource]}「${located.name}」（id ${id}）当前内容：\n${body}`
  }

  const query = String(call.query ?? '').trim().toLowerCase()
  const hit = (text: string) => (query ? text.toLowerCase().includes(query) : true)
  const out: string[] = []

  if (resource === 'character') {
    for (const character of snap.characters) {
      if (!hit(`${character.name} ${character.alias} ${character.role}`)) continue
      out.push(`- ${character.id} ${character.name || '未命名'} ｜ ${character.role || '未设定位'} ｜ 目标：${preview(character.goal, 40) || '空'}`)
      for (const stage of character.stages) out.push(`  · 阶段 ${stage.id} ${stage.name}${stage.isCurrent ? '（当前）' : ''}`)
    }
  } else if (resource === 'outline') {
    for (const item of snap.outlines) {
      if (!hit(`${item.title} ${item.content}`)) continue
      out.push(`- ${item.id} ${'  '.repeat(outlineDepth(snap, item))}${item.title || '未命名'} ｜ ${preview(item.content, 60) || '空'}`)
    }
  } else if (resource === 'chapter') {
    for (const chapter of snap.chapters) {
      if (!hit(`${chapter.title} ${chapter.summary}`)) continue
      out.push(`- ${chapter.id} ${chapter.title || '未命名'} ｜ ${chapter.status} ｜ ${preview(chapter.summary, 60) || '无大纲'}`)
    }
  } else if (resource === 'item') {
    for (const item of snap.items) {
      if (!hit(`${item.name} ${item.category} ${item.currentHolder}`)) continue
      out.push(`- ${item.id} ${item.name || '未命名'} ｜ ${item.category || '未分类'} ｜ 持有：${item.currentHolder || '—'}`)
    }
  } else if (resource === 'card_template') {
    for (const template of snap.templates) {
      if (!hit(`${template.name} ${template.description}`)) continue
      out.push(`- ${template.id} ${template.name || '未命名'} ｜ ${template.fields.length} 个字段`)
    }
  } else if (resource === 'card_field') {
    for (const template of snap.templates) {
      for (const field of template.fields) {
        if (!hit(`${field.label} ${field.fieldType}`)) continue
        out.push(`- ${field.id} ${template.name} · ${field.label}（${field.fieldType}）`)
      }
    }
  } else if (resource === 'note') {
    for (const note of snap.notes) {
      if (!hit(`${note.title} ${note.content}`)) continue
      out.push(`- ${note.id} ${note.title || '未命名'} ｜ ${preview(note.content, 40) || '空'}`)
    }
  } else if (resource === 'project') {
    out.push(`- ${snap.projectId} ${snap.project?.name ?? '当前作品'} ｜ 简介：${preview(snap.project?.description, 60) || '空'}`)
  }

  if (!out.length) return `没有匹配「${query || '（全部）'}」的${RESOURCE_LABELS[resource]}`
  const head = `共 ${out.length} 条（最多返回 40 条）：`
  return `${head}\n${out.slice(0, 40).join('\n')}`
}

// 删除动作：用户点「应用」后才调用，不可恢复
async function applyDelete(action: AgentAction): Promise<void> {
  const id = String(action.id ?? '').trim()
  if (!id) throw new Error('删除需要指定对象的 id')
  switch (action.resource) {
    case 'character':
      await api.deleteCharacter(id)
      return
    case 'character_stage':
      await api.deleteCharacterStage(id)
      return
    case 'outline':
      await api.deleteOutline(id)
      return
    case 'chapter':
      await api.deleteChapter(id)
      return
    case 'item':
      await api.deleteItem(id)
      return
    case 'note':
      await api.deleteNote(id)
      return
    case 'card_field':
      await api.deleteCardField(id)
      return
    default:
      throw new Error(`${action.resource} 暂不支持在对话里删除`)
  }
}

// 登场章节的空字符串转成 null（清空＝暂不进入任何章节）
function normalizeCharacterFields(fields: Record<string, string>): Record<string, string | null> {
  const output: Record<string, string | null> = { ...fields }
  if ('debutChapterId' in output) {
    output.debutChapterId = output.debutChapterId ? output.debutChapterId : null
  }
  return output
}

// 写动作：用户点「应用」后才调用
export async function applyAction(action: AgentAction, snap: WorkspaceSnapshot): Promise<void> {
  if (action.action === 'delete') {
    await applyDelete(action)
    return
  }
  const fields = sanitizeFields(action)
  if (!Object.keys(fields).length) throw new Error('没有可写入的字段')
  const id = String(action.id ?? '').trim()
  const isCreate = action.action === 'create' || !id

  if (action.resource === 'character') {
    if (isCreate) {
      const created = await api.createCharacter({
        projectId: snap.projectId,
        name: fields.name || '新角色',
        role: fields.role,
        gender: fields.gender,
        age: fields.age,
        debut: fields.debut
      })
      const rest = normalizeCharacterFields(restFields(fields, ['name', 'role', 'gender', 'age', 'debut']))
      if (Object.keys(rest).length) await api.updateCharacter(created.id, rest)
      return
    }
    await api.updateCharacter(id, normalizeCharacterFields(fields))
    return
  }

  if (action.resource === 'character_stage') {
    if (isCreate) throw new Error('暂不支持在对话里新建角色阶段，请先在角色编辑器里加一个阶段')
    await api.updateCharacterStage(id, fields)
    return
  }

  if (action.resource === 'outline') {
    if (isCreate) {
      const created = await api.createOutline({
        projectId: snap.projectId,
        parentId: action.parentId ?? null,
        title: fields.title || '新大纲',
        content: fields.content ?? ''
      })
      const rest = restFields(fields, ['title', 'content'])
      if (created.id && Object.keys(rest).length) await api.updateOutline(created.id, rest)
      return
    }
    await api.updateOutline(id, fields)
    return
  }

  if (action.resource === 'chapter') {
    if (isCreate) {
      const created = await api.createChapter({
        projectId: snap.projectId,
        title: fields.title || '新章节',
        summary: fields.summary ?? ''
      })
      const rest = restFields(fields, ['title', 'summary'])
      if (created.id && Object.keys(rest).length) await api.updateChapter(created.id, rest)
      return
    }
    await api.updateChapter(id, fields)
    return
  }

  if (action.resource === 'item') {
    if (isCreate) {
      const created = await api.createItem({
        projectId: snap.projectId,
        name: fields.name || '新物品',
        category: fields.category,
        currentHolder: fields.currentHolder
      })
      const rest = restFields(fields, ['name', 'category', 'currentHolder'])
      if (created.id && Object.keys(rest).length) await api.updateItem(created.id, rest)
      return
    }
    await api.updateItem(id, fields)
    return
  }

  if (action.resource === 'card_field') {
    if (isCreate) {
      const templateId = String(action.parentId ?? '').trim()
      if (!templateId) throw new Error('新字段需要用 parentId 指定模板 id')
      await api.createCardField(templateId, {
        label: fields.label || '新字段',
        fieldType: fields.fieldType,
        unit: fields.unit,
        options: fields.options
      })
      return
    }
    await api.updateCardField(id, fields)
    return
  }

  if (action.resource === 'card_template') {
    if (isCreate) throw new Error('属性卡模板只能改，不能新建')
    await api.updateCardTemplate(id, fields)
    return
  }

  if (action.resource === 'project') {
    if (!snap.project) throw new Error('当前没有打开的作品')
    await api.updateProject(snap.project.id, fields)
    return
  }

  if (action.resource === 'note') {
    if (isCreate) {
      const created = await api.createNote({ scope: 'project', projectId: snap.projectId, title: fields.title || '新记事' })
      const rest = restFields(fields, ['title'])
      if (created.id && Object.keys(rest).length) await api.updateNote(created.id, rest)
      return
    }
    await api.updateNote(id, fields)
    return
  }

  throw new Error(`不支持的对象类型：${action.resource}`)
}

function restFields(fields: Record<string, string>, skip: string[]): Record<string, string> {
  const output: Record<string, string> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (!skip.includes(key)) output[key] = value
  }
  return output
}

function tryParseObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const data = JSON.parse(trimmed)
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>
  } catch {
    /* 不是合法 JSON */
  }
  return null
}

function balancedObjects(raw: string): string[] {
  const found: string[] = []
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] !== '{') continue
    let depth = 0
    let inString = false
    let escape = false
    for (let j = i; j < raw.length; j += 1) {
      const char = raw[j]
      if (escape) {
        escape = false
        continue
      }
      if (char === '\\') {
        escape = true
        continue
      }
      if (char === '"') inString = !inString
      if (inString) continue
      if (char === '{') depth += 1
      if (char === '}') {
        depth -= 1
        if (depth === 0) {
          found.push(raw.slice(i, j + 1))
          break
        }
      }
    }
  }
  return found
}

function asReadCall(data: Record<string, unknown>): ReadCall | null {
  const tool = String(data.tool ?? '').trim()
  if (tool !== 'list' && tool !== 'get') return null
  return {
    tool,
    resource: String(data.resource ?? '').trim(),
    id: data.id ? String(data.id) : undefined,
    query: data.query ? String(data.query) : undefined
  }
}

function asActions(data: Record<string, unknown>): AgentAction[] | null {
  if (!Array.isArray(data.actions)) return null
  const list: AgentAction[] = []
  for (const entry of data.actions) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const resource = String(record.resource ?? '').trim()
    if (!FIELD_LABELS[resource]) continue
    const fieldsRaw = record.fields
    const fields: Record<string, string> = {}
    if (fieldsRaw && typeof fieldsRaw === 'object' && !Array.isArray(fieldsRaw)) {
      for (const [key, value] of Object.entries(fieldsRaw as Record<string, unknown>)) {
        if (typeof value === 'string') fields[key] = value
        else if (typeof value === 'number' || typeof value === 'boolean') fields[key] = String(value)
      }
    }
    const id = record.id ? String(record.id).trim() : ''
    const action = String(record.action ?? '').trim().toLowerCase()
    const kind = action === 'delete' ? 'delete' : action === 'create' || (!id && action !== 'update') ? 'create' : 'update'
    list.push({
      resource,
      action: kind,
      id: id || undefined,
      parentId: record.parentId ? String(record.parentId) : null,
      fields
    })
  }
  return list.length ? list : null
}

export interface ParsedReply {
  text: string
  tool?: ReadCall
  actions?: AgentAction[]
  reply?: string
  invalid?: string
}

export function parseAgentReply(raw: string): ParsedReply {
  const text = stripProtocol(raw)
  const blocks: string[] = []
  const fence = /```[a-zA-Z]*\s*\n?([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = fence.exec(raw))) blocks.push(match[1])
  for (const candidate of balancedObjects(raw)) blocks.push(candidate)

  let sawJson = false
  for (const block of blocks) {
    const data = tryParseObject(block)
    if (!data) continue
    sawJson = true
    const tool = asReadCall(data)
    if (tool) return { text, tool }
    const actions = asActions(data)
    if (actions) {
      return { text, actions, reply: typeof data.reply === 'string' ? data.reply.trim() : '' }
    }
  }
  if (sawJson) return { text, invalid: '模型输出的动作块格式不正确（缺少 actions 或 tool 字段），已忽略。' }
  return { text }
}

// 流式展示时把协议块从正文里剥掉，避免用户看到一堆 JSON
export function stripProtocol(raw: string): string {
  let text = String(raw ?? '')
  text = text.replace(/```[a-zA-Z]*\s*\n?[\s\S]*?```/g, '')
  const open = text.indexOf('```')
  if (open >= 0) text = text.slice(0, open)

  // 有些模型不加围栏，直接吐裸 JSON：只要是协议对象就整段去掉
  for (const candidate of balancedObjects(text)) {
    const data = tryParseObject(candidate)
    if (data && ('actions' in data || 'tool' in data)) text = text.split(candidate).join('')
  }

  // 还在流式输出、尚未闭合的裸协议对象，从 { 起整体隐藏
  const brace = text.indexOf('{')
  if (brace >= 0 && /"(tool|actions)"\s*:/.test(text.slice(brace))) {
    const tail = text.slice(brace)
    const closed = balancedObjects(tail).some((item) => item.length === tail.trim().length)
    if (!closed) text = text.slice(0, brace)
  }
  return text.replace(/\n{3,}/g, '\n\n').trim()
}
