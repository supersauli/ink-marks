<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { api } from '../api/client'
import type { BackupPayload, BackupResult } from '../api/types'
import { useNovelStore } from '../stores/novel'
import { useSettingsStore } from '../stores/settings'
import { useChatStore } from '../stores/chat'

const novel = useNovelStore()
const settings = useSettingsStore()
const chat = useChatStore()

const open = computed(() => novel.backupOpen)

const exportScope = ref<'project' | 'all'>('project')
const includeSecrets = ref(false)
const exportBusy = ref(false)
const exportInfo = ref('')

const importMode = ref<'merge' | 'replace'>('merge')
const fileInput = ref<HTMLInputElement | null>(null)
const filePayload = ref<BackupPayload | null>(null)
const fileName = ref('')
const importBusy = ref(false)
const importResult = ref<BackupResult | null>(null)

const error = ref('')
const notice = ref('')
let noticeTimer: number | null = null

const canExportProject = computed(() => Boolean(novel.project))
const payloadSummary = computed(() => {
  const payload = filePayload.value
  if (!payload) return ''
  const date = new Date(payload.exportedAt)
  const when = Number.isNaN(date.getTime()) ? payload.exportedAt : date.toLocaleString('zh-CN')
  const scope = payload.scope === 'project' ? payload.projectName || '单本作品' : '全部数据'
  const total = Object.values(payload.counts ?? {}).reduce((sum, count) => sum + (Number(count) || 0), 0)
  return `${scope} · ${when} · ${total} 条记录${payload.secretsIncluded ? ' · 含密钥' : ''}`
})

function flash(text: string) {
  notice.value = text
  if (noticeTimer) window.clearTimeout(noticeTimer)
  noticeTimer = window.setTimeout(() => {
    notice.value = ''
  }, 4200)
}

function safeFileName(text: string) {
  return text.replace(/[\\/:*?"<>|\r\n]/g, '_').trim().slice(0, 40) || '未命名'
}

async function download() {
  if (exportScope.value === 'project' && !canExportProject.value) return
  exportBusy.value = true
  error.value = ''
  exportInfo.value = ''
  try {
    await novel.flushAll()
    const payload = await api.exportBackup(
      exportScope.value,
      exportScope.value === 'project' ? novel.projectId : undefined,
      includeSecrets.value
    )
    const text = JSON.stringify(payload, null, 2)
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const stamp = new Date().toISOString().slice(0, 10)
    const base = exportScope.value === 'project' ? safeFileName(novel.project?.name ?? '作品') : '全部数据'
    const name = `墨迹备份_${base}_${stamp}.json`
    const link = document.createElement('a')
    link.href = url
    link.download = name
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    const total = Object.values(payload.counts).reduce((sum, count) => sum + count, 0)
    exportInfo.value = `已下载 ${name} · ${total} 条记录 · ${(text.length / 1024 / 1024).toFixed(2)} MB`
  } catch (err) {
    error.value = `导出失败：${(err as Error).message}`
  } finally {
    exportBusy.value = false
  }
}

async function chooseFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  error.value = ''
  importResult.value = null
  try {
    const payload = JSON.parse(await file.text()) as BackupPayload
    if (payload.format !== 'moji-backup') throw new Error('不是墨迹备份文件')
    if (!payload.tables || typeof payload.tables !== 'object' || Array.isArray(payload.tables)) {
      throw new Error('备份文件缺少数据表')
    }
    if (payload.version !== 1) throw new Error(`不支持的备份版本：${payload.version}`)
    filePayload.value = payload
    fileName.value = file.name
  } catch (err) {
    filePayload.value = null
    fileName.value = ''
    error.value = `读取备份失败：${(err as Error).message}`
  }
  input.value = ''
}

async function runImport() {
  const payload = filePayload.value
  if (!payload || importBusy.value) return
  if (importMode.value === 'replace') {
    const ok = window.confirm(
      '覆盖模式会先删除备份范围内的现有数据，再写入备份内容，无法撤销。\n\n确定要继续吗？'
    )
    if (!ok) return
  }
  importBusy.value = true
  error.value = ''
  try {
    await novel.flushAll()
    const result = await api.importBackup(payload, importMode.value)
    importResult.value = result
    await novel.bootstrap()
    await settings.load()
    await chat.load(novel.projectId)
    flash(`导入完成，写入 ${result.total} 条记录`)
  } catch (err) {
    error.value = `导入失败：${(err as Error).message}`
  } finally {
    importBusy.value = false
  }
}

function close() {
  novel.closeBackup()
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && open.value) close()
}

watch(open, (value) => {
  if (!value) return
  error.value = ''
  notice.value = ''
  if (!canExportProject.value) exportScope.value = 'all'
})

onMounted(() => document.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown)
  if (noticeTimer) window.clearTimeout(noticeTimer)
})
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="modal-overlay" @click.self="close">
      <div class="modal backup-modal">
        <header class="modal-head">
          <div>
            <div class="modal-title">数据备份与恢复</div>
            <div class="backup-sub">导出的是数据库内容，不只是正文：设定、大纲、属性、记事、版本历史都在里面</div>
          </div>
          <button class="btn btn-icon btn-ghost" title="关闭" @click="close">✕</button>
        </header>

        <div class="backup-body">
          <section class="panel">
            <h3>导出备份</h3>
            <div class="field">
              <span class="field-label">备份范围</span>
              <div class="seg">
                <button class="tag" :class="{ active: exportScope === 'project' }" :disabled="!canExportProject" @click="exportScope = 'project'">
                  当前小说
                </button>
                <button class="tag" :class="{ active: exportScope === 'all' }" @click="exportScope = 'all'">
                  全部数据
                </button>
              </div>
              <span class="field-note">
                {{ exportScope === 'project' ? '只含当前作品及其章节、角色、物品、记事与历史' : '含所有作品、全局记事、服务商与模型配置' }}
              </span>
            </div>

            <label class="check">
              <input v-model="includeSecrets" type="checkbox" />
              包含 API Key 与自定义请求头
            </label>
            <p class="hint">
              默认不包含密钥，备份文件可以安全留存或转移。若包含，导入时会一并恢复，请妥善保管。
            </p>
            <p v-if="exportInfo" class="result-box">{{ exportInfo }}</p>
          </section>

          <section class="panel">
            <h3>导入恢复</h3>
            <div class="field">
              <span class="field-label">备份文件</span>
              <button class="btn file-btn" :disabled="importBusy" @click="fileInput?.click()">
                {{ fileName || '选择 .json 备份文件' }}
              </button>
              <input ref="fileInput" class="hidden-file" type="file" accept=".json,application/json" @change="chooseFile" />
              <span v-if="filePayload" class="file-summary">{{ payloadSummary }}</span>
            </div>

            <div class="field">
              <span class="field-label">导入方式</span>
              <div class="seg">
                <button class="tag" :class="{ active: importMode === 'merge' }" @click="importMode = 'merge'">
                  合并（推荐）
                </button>
                <button class="tag" :class="{ active: importMode === 'replace' }" @click="importMode = 'replace'">
                  覆盖
                </button>
              </div>
              <span class="field-note">
                {{ importMode === 'merge' ? '同 ID 记录更新，其他现有数据保留' : '先删除备份范围内的现有数据，再写入备份内容' }}
              </span>
            </div>

            <div v-if="importResult" class="result-box scroll-y">
              导入完成：{{ importResult.mode === 'merge' ? '合并' : '覆盖' }} ·
              {{ importResult.scope === 'project' ? '单本' : '全部' }} ·
              写入 {{ importResult.total }} 条记录
            </div>
            <p class="hint">导入完成后会自动重新加载作品列表、设置与对话记录。</p>
          </section>
        </div>

        <footer class="modal-foot">
          <span v-if="notice" class="backup-notice">{{ notice }}</span>
          <span v-if="error" class="backup-error">{{ error }}</span>
          <button class="btn" @click="close">关闭</button>
          <button class="btn" :disabled="!filePayload || importBusy" @click="runImport">
            {{ importBusy ? '导入中…' : '导入备份' }}
          </button>
          <button class="btn btn-primary" :disabled="exportBusy || (exportScope === 'project' && !canExportProject)" @click="download">
            {{ exportBusy ? '导出中…' : '下载备份' }}
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.backup-modal {
  width: min(920px, 94vw);
}
.backup-sub {
  margin-top: 4px;
  font-size: 12px;
  color: var(--muted);
}
.backup-body {
  display: grid;
  grid-template-columns: 1fr 1fr;
  height: min(60vh, 520px);
  min-height: 340px;
}
.panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 18px 22px;
  overflow-y: auto;
}
.panel:first-child {
  border-right: 1px solid var(--border);
}
.panel h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--ink);
}
.field {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.field-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-soft);
}
.field-note {
  font-size: 10.5px;
  line-height: 1.6;
  color: var(--muted);
}
.seg {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.seg .tag[disabled] {
  opacity: 0.45;
  cursor: not-allowed;
}
.check {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--ink-soft);
  cursor: pointer;
}
.check input {
  accent-color: var(--accent);
}
.file-btn {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hidden-file {
  display: none;
}
.file-summary {
  font-size: 11px;
  color: var(--muted);
}
.hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.75;
  color: var(--muted);
}
.result-box {
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--success-soft);
  color: var(--success);
  font-size: 11.5px;
  line-height: 1.7;
}
.backup-notice {
  margin-right: auto;
  font-size: 11.5px;
  color: var(--success);
}
.backup-error {
  margin-right: auto;
  font-size: 11.5px;
  color: var(--danger);
}

@media (max-width: 780px) {
  .backup-body {
    grid-template-columns: 1fr;
    grid-template-rows: auto auto;
    height: min(72vh, 640px);
  }
  .panel:first-child {
    border-right: none;
    border-bottom: 1px solid var(--border);
  }
}
</style>
