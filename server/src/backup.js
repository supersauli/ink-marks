import { db } from './db.js'

export const BACKUP_FORMAT = 'moji-backup'
export const BACKUP_VERSION = 1

/**
 * 备份覆盖的全部表。顺序即导入顺序：父表在前，子表在后。
 * group = project：本身带 project_id；child：靠父表 ID 归属；global：跨作品配置。
 */
export const BACKUP_TABLES = [
  { name: 'projects', pk: 'id', group: 'project' },
  { name: 'providers', pk: 'id', group: 'global', secretColumns: ['api_key', 'extra_headers'] },
  { name: 'models', pk: 'id', group: 'global' },
  { name: 'settings', pk: 'key', group: 'global' },
  { name: 'outline_items', pk: 'id', group: 'project' },
  { name: 'chapters', pk: 'id', group: 'project' },
  { name: 'blocks', pk: 'id', group: 'child' },
  { name: 'characters', pk: 'id', group: 'project' },
  { name: 'character_stages', pk: 'id', group: 'child' },
  { name: 'character_status_logs', pk: 'id', group: 'child' },
  { name: 'character_skills', pk: 'id', group: 'child' },
  { name: 'character_relations', pk: 'id', group: 'project' },
  { name: 'card_templates', pk: 'id', group: 'project' },
  { name: 'card_fields', pk: 'id', group: 'child' },
  { name: 'items', pk: 'id', group: 'project' },
  { name: 'item_events', pk: 'id', group: 'child' },
  { name: 'attribute_values', pk: 'id', group: 'child' },
  { name: 'attribute_logs', pk: 'id', group: 'child' },
  { name: 'notes', pk: 'id', group: 'project' },
  { name: 'revisions', pk: 'id', group: 'project' },
  { name: 'versions', pk: 'id', group: 'project' },
  { name: 'chat_messages', pk: 'id', group: 'project' },
  { name: 'llm_usage_logs', pk: 'id', group: 'project' }
]

const TABLE_BY_NAME = new Map(BACKUP_TABLES.map((entry) => [entry.name, entry]))

async function readAllTables() {
  const data = {}
  for (const table of BACKUP_TABLES) {
    data[table.name] = await db.prepare(`SELECT * FROM ${table.name}`).all()
  }
  return data
}

function deriveIds(data, projectId) {
  const rowIds = (name, filter) => new Set((data[name] ?? []).filter(filter).map((row) => row.id))
  const chapterIds = rowIds('chapters', (row) => row.project_id === projectId)
  const characterIds = rowIds('characters', (row) => row.project_id === projectId)
  const templateIds = rowIds('card_templates', (row) => row.project_id === projectId)
  const itemIds = rowIds('items', (row) => row.project_id === projectId)
  const fieldIds = rowIds('card_fields', (row) => templateIds.has(row.template_id))
  const attributeIds = new Set()
  for (const name of ['attribute_values', 'attribute_logs']) {
    for (const row of data[name] ?? []) {
      if (
        fieldIds.has(row.field_id) ||
        (row.entity_type === 'character' && characterIds.has(row.entity_id)) ||
        (row.entity_type === 'item' && itemIds.has(row.entity_id))
      ) {
        attributeIds.add(row.id)
      }
    }
  }
  return { chapterIds, characterIds, templateIds, itemIds, fieldIds, attributeIds }
}

function rowBelongsToProject(tableName, row, ids, projectId) {
  if (tableName === 'projects') return row.id === projectId
  if (TABLE_BY_NAME.get(tableName)?.group === 'project') return row.project_id === projectId
  switch (tableName) {
    case 'blocks':
      return ids.chapterIds.has(row.chapter_id)
    case 'character_stages':
    case 'character_status_logs':
    case 'character_skills':
      return ids.characterIds.has(row.character_id)
    case 'card_fields':
      return ids.fieldIds.has(row.template_id)
    case 'item_events':
      return ids.itemIds.has(row.item_id)
    case 'attribute_values':
    case 'attribute_logs':
      return ids.attributeIds.has(row.id)
    default:
      return false
  }
}

function stripSecrets(table, rows) {
  if (!table.secretColumns?.length) return rows
  return rows.map((row) => {
    const copy = { ...row }
    for (const column of table.secretColumns) delete copy[column]
    return copy
  })
}

export async function exportBackup({ scope, projectId = '', includeSecrets = false }) {
  if (scope !== 'all' && scope !== 'project') throw new Error('备份范围无效')
  const data = await readAllTables()
  const tables = {}
  let project = null

  if (scope === 'project') {
    project = data.projects.find((row) => row.id === projectId)
    if (!project) throw new Error('作品不存在')
    const ids = deriveIds(data, projectId)
    for (const table of BACKUP_TABLES) {
      const rows = data[table.name].filter((row) => rowBelongsToProject(table.name, row, ids, projectId))
      tables[table.name] = includeSecrets ? rows : stripSecrets(table, rows)
    }
  } else {
    for (const table of BACKUP_TABLES) {
      tables[table.name] = includeSecrets ? data[table.name] : stripSecrets(table, data[table.name])
    }
  }

  const counts = {}
  for (const table of BACKUP_TABLES) counts[table.name] = tables[table.name].length

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    scope,
    projectId: scope === 'project' ? projectId : null,
    projectName: project?.name ?? null,
    secretsIncluded: Boolean(includeSecrets),
    counts,
    tables
  }
}

async function tableColumns(tableName) {
  const columns = await db.prepare(`PRAGMA table_info(${tableName})`).all()
  return new Set(columns.map((column) => column.name))
}

async function upsertRows(table, rows, secretsIncluded) {
  const allowed = await tableColumns(table.name)
  let processed = 0
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const clean = { ...row }
    if (!secretsIncluded) {
      for (const column of table.secretColumns ?? []) delete clean[column]
    }
    const columns = Object.keys(clean).filter((column) => allowed.has(column))
    if (!columns.length) continue
    const values = columns.map((column) => clean[column] ?? null)
    const placeholders = columns.map(() => '?').join(', ')
    const assignments = columns
      .filter((column) => column !== table.pk)
      .map((column) => `${column} = excluded.${column}`)
      .join(', ')
    const sql = assignments
      ? `INSERT INTO ${table.name} (${columns.join(', ')}) VALUES (${placeholders}) ON CONFLICT(${table.pk}) DO UPDATE SET ${assignments}`
      : `INSERT INTO ${table.name} (${columns.join(', ')}) VALUES (${placeholders}) ON CONFLICT(${table.pk}) DO NOTHING`
    await db.prepare(sql).run(...values)
    processed += 1
  }
  return processed
}

async function deleteByIds(table, ids) {
  const list = [...ids].slice(0, 500)
  if (!list.length) return
  const placeholders = list.map(() => '?').join(', ')
  await db.prepare(`DELETE FROM ${table.name} WHERE ${table.pk} IN (${placeholders})`).run(...list)
}

async function clearForReplace(payload, projectId) {
  const scope = payload.scope === 'project' ? 'project' : 'all'
  const tables = payload.tables ?? {}
  const ids = scope === 'project' ? deriveIds(tables, projectId) : null
  for (const table of [...BACKUP_TABLES].reverse()) {
    if (scope === 'all') {
      await db.prepare(`DELETE FROM ${table.name}`).run()
      continue
    }
    if (table.group === 'project') {
      await db.prepare(`DELETE FROM ${table.name} WHERE project_id = ?`).run(projectId)
      continue
    }
    if (table.group !== 'child') continue
    let targets = []
    if (table.name === 'blocks') targets = ids.chapterIds
    else if (['character_stages', 'character_status_logs', 'character_skills'].includes(table.name)) targets = ids.characterIds
    else if (table.name === 'card_fields') targets = ids.fieldIds
    else if (table.name === 'item_events') targets = ids.itemIds
    else if (['attribute_values', 'attribute_logs'].includes(table.name)) targets = ids.attributeIds
    const rows = tables[table.name] ?? []
    const rowIds = new Set(targets.size ? [...targets] : rows.map((row) => row?.[table.pk]).filter(Boolean))
    await deleteByIds(table, rowIds)
  }
}

export async function importBackup(payload, mode = 'merge') {
  if (!payload || typeof payload !== 'object') throw new Error('备份内容不是 JSON 对象')
  if (payload.format !== BACKUP_FORMAT) throw new Error('不是墨迹备份文件')
  if (payload.version !== BACKUP_VERSION) throw new Error(`不支持的备份版本：${payload.version}`)
  if (!payload.tables || typeof payload.tables !== 'object' || Array.isArray(payload.tables)) {
    throw new Error('备份文件缺少数据表')
  }
  if (mode !== 'merge' && mode !== 'replace') throw new Error('导入模式无效')

  const scopes = payload.scope === 'project' ? 'project' : 'all'
  const projectId = scopes === 'project' ? payload.projectId || '' : ''
  if (scopes === 'project' && !projectId) throw new Error('单本备份缺少作品 ID')

  const secretsIncluded = payload.secretsIncluded === true
  if (mode === 'replace') await clearForReplace(payload, projectId)

  const inserted = {}
  let total = 0
  for (const table of BACKUP_TABLES) {
    const rows = payload.tables[table.name] ?? []
    if (!Array.isArray(rows)) throw new Error(`备份中的 ${table.name} 不是数组`)
    inserted[table.name] = await upsertRows(table, rows, secretsIncluded)
    total += inserted[table.name]
  }
  return { mode, scope: scopes, projectId: projectId || null, secretsIncluded, inserted, total }
}
