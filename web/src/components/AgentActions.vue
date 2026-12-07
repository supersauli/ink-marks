<script setup lang="ts">
import { computed, reactive } from 'vue'
import { api } from '../api/client'
import { applyAction, describeActions, snapshotOf, type AgentAction } from '../utils/agentTools'
import { useNovelStore } from '../stores/novel'

const props = defineProps<{ actions: AgentAction[] }>()
const novel = useNovelStore()

type State = 'idle' | 'applying' | 'applied' | 'failed' | 'skipped'
const states = reactive<Record<number, State>>({})
const notes = reactive<Record<number, string>>({})
const expanded = reactive<Record<string, boolean>>({})

const snapshot = computed(() =>
  snapshotOf({
    projectId: novel.projectId,
    project: novel.project,
    outlines: novel.outlines,
    chapters: novel.chapters,
    characters: novel.characters,
    items: novel.items,
    templates: novel.templates,
    notes: novel.projectNotes
  })
)

const views = computed(() => describeActions(snapshot.value, props.actions))
const pending = computed(() => views.value.filter((view) => !states[view.index] || states[view.index] === 'idle'))
const applied = computed(() => views.value.filter((view) => states[view.index] === 'applied').length)

function stateOf(index: number): State {
  return states[index] ?? 'idle'
}

async function refresh(action: AgentAction) {
  if (action.resource === 'project') {
    try {
      novel.projects = await api.listProjects()
    } catch {
      /* 刷新失败不影响已写入的结果 */
    }
    return
  }
  await novel.reloadProjectLists()
  const id = action.id
  if (!id) return

  // 删除后不能再选中已消失的对象：清掉当前选中并关掉对应页签
  if (action.action === 'delete') {
    if (action.resource === 'character' && novel.activeCharacterId === id) {
      novel.activeCharacterId = ''
      await novel.closeTabFor('character', id)
    }
    if (action.resource === 'outline' && novel.activeOutlineId === id) {
      novel.activeOutlineId = ''
      await novel.closeTabFor('outline', id)
    }
    if (action.resource === 'item' && novel.activeItemId === id) {
      novel.activeItemId = ''
      await novel.closeTabFor('item', id)
    }
    if (action.resource === 'chapter' && novel.activeChapterId === id) {
      novel.activeChapterId = ''
      novel.chapter = null
      await novel.closeTabFor('chapter', id)
    }
    return
  }

  if (action.resource === 'character' && novel.activeCharacterId === id) await novel.selectCharacter(id)
  if (action.resource === 'outline' && novel.activeOutlineId === id) await novel.selectOutline(id)
  if (action.resource === 'item' && novel.activeItemId === id) await novel.selectItem(id)
  if (action.resource === 'chapter' && novel.activeChapterId === id) await novel.selectChapter(id)
}

async function applyOne(index: number) {
  if (stateOf(index) === 'applying' || stateOf(index) === 'applied') return
  const action = props.actions[index]
  if (!action) return
  states[index] = 'applying'
  notes[index] = ''
  try {
    await applyAction(action, snapshot.value)
    states[index] = 'applied'
    await refresh(action)
  } catch (error) {
    states[index] = 'failed'
    notes[index] = (error as Error).message
  }
}

async function applyAll() {
  for (const view of views.value) {
    if (stateOf(view.index) !== 'idle') continue
    await applyOne(view.index)
  }
}

function skip(index: number) {
  if (stateOf(index) === 'applied') return
  states[index] = 'skipped'
}

function toggle(key: string) {
  expanded[key] = !expanded[key]
}

function isLong(text: string) {
  return text.length > 120 || text.includes('\n')
}
</script>

<template>
  <div class="actions">
    <div class="actions-head">
      <span class="actions-title">待确认修改</span>
      <span class="actions-count">{{ applied }}/{{ views.length }}</span>
      <button v-if="pending.length" class="mini-btn primary" :disabled="!pending.length" @click="applyAll">
        全部应用
      </button>
    </div>

    <div v-for="view in views" :key="view.index" class="action" :class="stateOf(view.index)">
      <div class="action-head">
        <span class="action-resource" :class="{ danger: view.isDelete }">{{ view.resourceLabel }}</span>
        <span class="action-target">{{ view.targetName }}</span>
        <span v-if="view.isCreate" class="action-new">新建</span>
        <span v-if="view.isDelete" class="action-delete">删除</span>
        <span v-if="stateOf(view.index) === 'applied'" class="action-state ok">已应用</span>
        <span v-else-if="stateOf(view.index) === 'failed'" class="action-state bad">失败</span>
        <span v-else-if="stateOf(view.index) === 'skipped'" class="action-state muted">已忽略</span>
      </div>

      <div v-if="view.error" class="action-error">{{ view.error }}</div>
      <div v-else-if="view.isDelete" class="delete-warning">
        将永久删除「{{ view.targetName }}」{{ view.resourceLabel }}及其附属数据，删除后无法恢复。
      </div>

      <div v-for="row in view.rows" v-else :key="row.label" class="row">
        <div class="row-label">{{ row.label }}</div>
        <div class="row-body">
          <div v-if="!view.isCreate && row.before" class="row-before" :class="{ strike: row.changed }">
            {{ row.before }}
          </div>
          <div
            v-if="row.changed"
            class="row-after"
            :class="{ clamp: !expanded[`${view.index}-${row.label}`] && isLong(row.after) }"
            @click="toggle(`${view.index}-${row.label}`)"
          >
            {{ row.after }}
          </div>
          <div v-else class="row-same">未变化</div>
        </div>
      </div>

      <div v-if="notes[view.index]" class="action-error">{{ notes[view.index] }}</div>

      <div class="action-foot">
        <button
          class="mini-btn"
          :class="view.isDelete ? 'danger' : 'primary'"
          :disabled="stateOf(view.index) !== 'idle'"
          @click="applyOne(view.index)"
        >
          {{ stateOf(view.index) === 'applying' ? '处理中…' : view.isDelete ? '删除' : '应用' }}
        </button>
        <button class="mini-btn" :disabled="stateOf(view.index) !== 'idle'" @click="skip(view.index)">忽略</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.actions {
  margin-top: 6px;
  border: 1px solid var(--border-strong);
  border-radius: 9px;
  background: var(--surface);
  overflow: hidden;
}
.actions-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  background: var(--surface-3);
  border-bottom: 1px solid var(--border);
}
.actions-title {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--ink-soft);
}
.actions-count {
  font-size: 10.5px;
  color: var(--muted);
}
.actions-head .mini-btn {
  margin-left: auto;
}

.action {
  padding: 8px 10px 9px;
  border-bottom: 1px solid var(--border);
}
.action:last-child {
  border-bottom: none;
}
.action.applied {
  background: var(--success-soft);
}
.action.skipped {
  opacity: 0.55;
}
.action.failed {
  background: var(--danger-soft);
}
.action-head {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.action-resource {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--accent-2-soft);
  color: var(--accent-2);
}
.action-target {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink);
  max-width: 190px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.action-new {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent);
}
.action-resource.danger {
  background: var(--danger-soft);
  color: var(--danger);
}
.action-delete {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--danger-soft);
  color: var(--danger);
}
.delete-warning {
  margin-top: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 11px;
  line-height: 1.6;
}
.action-state {
  margin-left: auto;
  font-size: 10.5px;
}
.action-state.ok {
  color: var(--success);
}
.action-state.bad {
  color: var(--danger);
}
.action-state.muted {
  color: var(--muted);
}

.row {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}
.row-label {
  flex: 0 0 46px;
  font-size: 10.5px;
  color: var(--muted);
  padding-top: 2px;
}
.row-body {
  flex: 1;
  min-width: 0;
}
.row-before {
  font-size: 11px;
  line-height: 1.7;
  color: var(--muted);
  max-height: 42px;
  overflow: hidden;
}
.row-before.strike {
  text-decoration: line-through;
  opacity: 0.75;
}
.row-after {
  font-size: 11.5px;
  line-height: 1.75;
  color: var(--ink-soft);
  border-left: 2px solid var(--accent);
  padding-left: 6px;
  margin-top: 2px;
  white-space: pre-wrap;
  word-break: break-word;
  cursor: pointer;
}
.row-after.clamp {
  max-height: 62px;
  overflow: hidden;
}
.row-same {
  font-size: 11px;
  color: var(--muted);
}

.action-error {
  margin-top: 5px;
  font-size: 10.5px;
  line-height: 1.6;
  color: var(--danger);
}

.action-foot {
  display: flex;
  gap: 6px;
  margin-top: 7px;
}
.mini-btn {
  height: 22px;
  padding: 0 9px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface-2);
  color: var(--ink-soft);
  font-size: 11px;
}
.mini-btn:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}
.mini-btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.mini-btn.primary:hover:not(:disabled) {
  background: var(--accent-strong);
  color: #fff;
}
.mini-btn.danger {
  background: var(--danger);
  border-color: var(--danger);
  color: #fff;
}
.mini-btn.danger:hover:not(:disabled) {
  opacity: 0.88;
}
.mini-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>
