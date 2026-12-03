<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { PROVIDER_PRESETS, useSettingsStore } from '../stores/settings'
import { useVimStore } from '../stores/vim'
import UsagePanel from './UsagePanel.vue'

const settings = useSettingsStore()
const vim = useVimStore()
const activeTab = ref<'models' | 'usage' | 'editor'>('models')

// 一眼看出当前页面是不是最新构建
const buildTime = typeof __BUILD_TIME__ === 'string' ? __BUILD_TIME__ : '开发模式'

const selectedId = ref(settings.providers[0]?.id ?? '')
const provider = computed(() => settings.providers.find((item) => item.id === selectedId.value) ?? null)

const form = reactive({ name: '', baseUrl: '', apiKey: '', apiType: 'openai', extraHeaders: '{}', preset: '' })
const showKey = ref(false)
const savingProvider = ref(false)
const formError = ref('')
const flashMessage = ref('')

// 接口类型：openai = 原来的 OpenAI 兼容 /chat/completions；dsh = DSH 的 dsh-api-expand 插件
const API_TYPES = [
  { value: 'openai', label: 'OpenAI 兼容接口' },
  { value: 'dsh', label: 'DSH 插件接口（dsh-api-expand）' }
]
// DSH Agent 运行模式。前 4 个是 DSH 内置；后几个由社区插件提供，
// 取决于 DSH 端是否注册了该 preset（以「拉取模型列表」返回的 presets 为准）。
const DSH_PRESETS = [
  { value: '', label: 'DSH 默认模式（不指定）' },
  { value: 'standard', label: '标准模式 standard' },
  { value: 'ptc', label: 'PTC 模式（程序化工具调用）' },
  { value: 'minimal', label: '极简模式 minimal' },
  { value: 'cordis', label: 'Cordis 模式' },
  { value: 'unrestricted', label: '无限制模式 unrestricted' },
  { value: 'liangshen', label: '梁神模式' },
  { value: 'redteam', label: '红队模式' }
]
// 用表单里的值判断，切换下拉立即生效，不必先保存
const isDsh = computed(() => form.apiType === 'dsh')
// 已知模式的中文名；拉取模型列表后，DSH 实际注册的模式会动态并入
const PRESET_LABELS: Record<string, string> = {
  standard: '标准模式',
  ptc: 'PTC 模式（程序化工具调用）',
  minimal: '极简模式',
  cordis: 'Cordis 模式',
  unrestricted: '无限制模式',
  liangshen: '梁神模式',
  redteam: '红队模式'
}
const presetOptions = computed(() => {
  // 先放静态顺序，再补上 DSH 返回但静态表里没有的自定义模式
  const ids = new Set(DSH_PRESETS.map((p) => p.value).filter(Boolean))
  const options = DSH_PRESETS.map((p) => ({ ...p }))
  for (const id of remotePresets.value) {
    if (ids.has(id)) continue
    ids.add(id)
    options.push({ value: id, label: `${PRESET_LABELS[id] ?? id} ${id}` })
  }
  return options
})

let flashTimer: number | null = null
function flash(text: string) {
  flashMessage.value = text
  if (flashTimer) window.clearTimeout(flashTimer)
  flashTimer = window.setTimeout(() => {
    flashMessage.value = ''
  }, 2600)
}

const testInfo = ref('')
const remoteList = ref<string[]>([])
// DSH 拉取模型列表时一并带回当前注册的 Agent 模式，动态补全下拉
const remotePresets = ref<string[]>([])

interface ModelEdit {
  name: string
  displayName: string
  temperature: number
  maxTokens: number
  contextLength: number
  extraBody: string
}

const modelEdits = reactive<Record<string, ModelEdit>>({})

// 服务商列表是异步加载的，加载完成后确保有一个选中的服务商
watch(
  () => settings.providers,
  (list) => {
    if (!list.some((item) => item.id === selectedId.value)) {
      selectedId.value = list[0]?.id ?? ''
    }
  },
  { immediate: true }
)

watch(
  () => provider.value?.id,
  () => {
    form.name = provider.value?.name ?? ''
    form.baseUrl = provider.value?.baseUrl ?? ''
    form.apiKey = provider.value?.apiKey ?? ''
    form.apiType = provider.value?.apiType || 'openai'
    form.extraHeaders = provider.value?.extraHeaders || '{}'
    form.preset = provider.value?.preset || ''
    formError.value = ''
    testInfo.value = ''
    remoteList.value = []
    remotePresets.value = []
    resetModelEdits()
  },
  { immediate: true }
)

// 新建服务商 ---------------------------------------------------------------
const presetIndex = ref(0)
const newProvider = reactive({
  name: PROVIDER_PRESETS[0].name,
  baseUrl: PROVIDER_PRESETS[0].baseUrl,
  apiType: PROVIDER_PRESETS[0].apiType ?? 'openai'
})
const creating = ref(false)

function applyPreset(index: number) {
  presetIndex.value = index
  const preset = PROVIDER_PRESETS[index]
  newProvider.name = preset.name
  newProvider.baseUrl = preset.baseUrl
  newProvider.apiType = preset.apiType ?? 'openai'
}

async function createProvider() {
  if (!newProvider.name.trim()) return
  creating.value = true
  formError.value = ''
  try {
    const fallbackUrl = newProvider.apiType === 'dsh' ? 'http://127.0.0.1:3080' : 'https://api.openai.com/v1'
    const created = await settings.createProvider({
      name: newProvider.name.trim(),
      baseUrl: newProvider.baseUrl.trim() || fallbackUrl,
      apiType: newProvider.apiType
    })
    selectedId.value = created.id
    flash(
      newProvider.apiType === 'dsh'
        ? '已创建 DSH 服务商，接着填 Token 即可对话（模型已预置为「DSH 默认模型」）'
        : '已创建服务商，接着填写 API Key 并添加模型'
    )
  } catch (error) {
    formError.value = (error as Error).message
  } finally {
    creating.value = false
  }
}

// 保存 / 删除服务商 -------------------------------------------------------
async function saveProviderForm() {
  if (!provider.value) return
  savingProvider.value = true
  formError.value = ''
  try {
    await settings.saveProvider(provider.value.id, {
      name: form.name.trim() || provider.value.name,
      baseUrl: form.baseUrl.trim(),
      apiKey: form.apiKey,
      apiType: form.apiType,
      extraHeaders: form.extraHeaders.trim() || '{}',
      preset: form.preset
    })
    flash('服务商已保存')
  } catch (error) {
    formError.value = (error as Error).message
  } finally {
    savingProvider.value = false
  }
}

async function removeProvider() {
  if (!provider.value) return
  if (!window.confirm(`删除服务商「${provider.value.name}」？它下面的模型配置也会一起删除。`)) return
  try {
    await settings.removeProvider(provider.value.id)
    selectedId.value = settings.providers[0]?.id ?? ''
  } catch (error) {
    formError.value = (error as Error).message
  }
}

// 测试连接 / 远程模型 ------------------------------------------------------
const testing = ref(false)

async function testConnection() {
  if (!provider.value) return
  testing.value = true
  testInfo.value = ''
  try {
    const result = await settings.testProvider(provider.value.id, form.apiKey || undefined)
    testInfo.value = result.ok ? `连接成功，可用模型 ${result.count ?? 0} 个` : `连接失败：${result.error || '未知错误'}`
  } catch (error) {
    testInfo.value = `连接失败：${(error as Error).message}`
  } finally {
    testing.value = false
  }
}

const remoteLoading = ref(false)

async function loadRemoteModels() {
  if (!provider.value) return
  remoteLoading.value = true
  testInfo.value = ''
  try {
    const result = await settings.remoteModels(provider.value.id, form.apiKey || undefined)
    const existing = new Set(provider.value.models.map((model) => model.name))
    remoteList.value = result.models.filter((name) => !existing.has(name))
    if (result.presets?.length) remotePresets.value = result.presets
    const presetTip = result.presets?.length ? `，${result.presets.length} 种运行模式` : ''
    testInfo.value = `拉取到 ${result.models.length} 个模型，${remoteList.value.length} 个尚未添加${presetTip}`
  } catch (error) {
    testInfo.value = `拉取失败：${(error as Error).message}`
  } finally {
    remoteLoading.value = false
  }
}

// 模型编辑 ---------------------------------------------------------------
function resetModelEdits() {
  for (const key of Object.keys(modelEdits)) delete modelEdits[key]
  for (const model of provider.value?.models ?? []) {
    modelEdits[model.id] = {
      name: model.name,
      displayName: model.displayName,
      temperature: model.temperature,
      maxTokens: model.maxTokens,
      contextLength: model.contextLength ?? 0,
      extraBody: model.extraBody ?? '{}'
    }
  }
}

async function saveModelRow(id: string) {
  const edit = modelEdits[id]
  if (!edit || !edit.name.trim()) return
  try {
    const updated = await settings.saveModel(id, {
      name: edit.name.trim(),
      displayName: edit.displayName.trim() || edit.name.trim(),
      temperature: Number(edit.temperature),
      maxTokens: Number(edit.maxTokens),
      contextLength: Number(edit.contextLength),
      extraBody: edit.extraBody?.trim() || '{}'
    })
    modelEdits[id] = {
      name: updated.name,
      displayName: updated.displayName,
      temperature: updated.temperature,
      maxTokens: updated.maxTokens,
      contextLength: updated.contextLength ?? 0,
      extraBody: updated.extraBody ?? '{}'
    }
    flash('模型已保存')
  } catch (error) {
    formError.value = (error as Error).message
  }
}

async function setDefaultModel(id: string) {
  try {
    await settings.saveModel(id, { isDefault: true })
    resetModelEdits()
    settings.selectModel(id)
    flash('已设为默认模型')
  } catch (error) {
    formError.value = (error as Error).message
  }
}

async function removeModel(id: string) {
  if (!window.confirm('删除这个模型配置？已使用的历史记录不受影响。')) return
  try {
    await settings.removeModel(id)
    delete modelEdits[id]
  } catch (error) {
    formError.value = (error as Error).message
  }
}

const newModel = reactive({ name: '', displayName: '', temperature: 0.7, maxTokens: 4096 })
const addingModel = ref(false)

async function addModel(name?: string) {
  if (!provider.value) return
  const modelName = (name ?? newModel.name).trim()
  if (!modelName) return
  addingModel.value = true
  try {
    const created = await settings.addModel(provider.value.id, {
      name: modelName,
      displayName: name ? modelName : newModel.displayName.trim() || modelName,
      temperature: Number(newModel.temperature),
      maxTokens: Number(newModel.maxTokens)
    })
    modelEdits[created.id] = {
      name: created.name,
      displayName: created.displayName,
      temperature: created.temperature,
      maxTokens: created.maxTokens,
      contextLength: created.contextLength ?? 0,
      extraBody: created.extraBody ?? '{}'
    }
    remoteList.value = remoteList.value.filter((item) => item !== modelName)
    if (!name) {
      newModel.name = ''
      newModel.displayName = ''
    }
    flash(`已添加模型 ${modelName}`)
  } catch (error) {
    formError.value = (error as Error).message
  } finally {
    addingModel.value = false
  }
}

function close() {
  settings.closeSettings()
}
</script>

<template>
  <Teleport to="body">
    <div v-if="settings.settingsOpen" class="modal-overlay" @click.self="close">
      <div class="modal settings-modal">
        <header class="modal-head">
          <div>
            <div class="modal-title">模型与服务商</div>
            <div class="modal-sub">所有配置保存在本地 SQLite，API Key 不会离开这台机器</div>
          </div>
          <div class="head-tabs">
            <button class="btn btn-sm" :class="{ 'btn-primary': activeTab === 'models' }" @click="activeTab = 'models'">
              服务商与模型
            </button>
            <button class="btn btn-sm" :class="{ 'btn-primary': activeTab === 'usage' }" @click="activeTab = 'usage'">
              用量统计
            </button>
            <button class="btn btn-sm" :class="{ 'btn-primary': activeTab === 'editor' }" @click="activeTab = 'editor'">
              编辑器
            </button>
          </div>
          <button class="btn btn-icon btn-ghost" title="关闭" @click="close">✕</button>
        </header>

        <div class="settings-body">
          <template v-if="activeTab === 'models'">
          <aside class="provider-list">
            <div class="list-head">服务商</div>
            <div class="providers scroll-y">
              <button
                v-for="item in settings.providers"
                :key="item.id"
                class="provider-item"
                :class="{ active: item.id === selectedId }"
                @click="selectedId = item.id"
              >
                <span class="provider-name">
                  {{ item.name }}
                  <span v-if="item.apiType === 'dsh'" class="tag-dsh">DSH</span>
                </span>
                <span class="provider-meta">{{ item.models.length }} 个模型</span>
              </button>
              <div v-if="!settings.providers.length" class="empty-state">还没有服务商，先在下面新增一个。</div>
            </div>

            <div class="new-provider">
              <div class="list-head">新增服务商</div>
              <select
                class="select"
                :value="presetIndex"
                @change="applyPreset(Number(($event.target as HTMLSelectElement).value))"
              >
                <option v-for="(preset, index) in PROVIDER_PRESETS" :key="preset.name" :value="index">
                  {{ preset.name }}
                </option>
              </select>
              <p class="hint preset-hint">{{ PROVIDER_PRESETS[presetIndex].hint }}</p>
              <input v-model="newProvider.name" class="input" placeholder="服务商名称" />
              <input v-model="newProvider.baseUrl" class="input" placeholder="Base URL，例如 https://api.deepseek.com/v1" />
              <button class="btn" :disabled="creating" @click="createProvider">
                {{ creating ? '创建中…' : '＋ 创建服务商' }}
              </button>
            </div>
          </aside>

          <section class="provider-detail">
            <div v-if="!provider" class="empty-state detail-empty">
              从左侧选择一个服务商，或先在左下方新增。<br />
              需要填写 Base URL、API Key，再添加要用的模型名称。
            </div>

            <template v-else>
              <div class="detail-head">
                <div>
                  <div class="detail-title">{{ provider.name }}</div>
                  <div class="detail-sub">
                    {{ isDsh ? 'DSH 插件接口 · 非流式，一次返回本轮完整结果' : 'OpenAI 兼容接口 · 支持流式输出' }}
                  </div>
                </div>
                <button class="btn btn-danger btn-sm" @click="removeProvider">删除服务商</button>
              </div>

              <div class="form-grid">
                <label class="field">
                  <span class="label">名称</span>
                  <input v-model="form.name" class="input" placeholder="DeepSeek" />
                </label>
                <label class="field">
                  <span class="label">接口类型</span>
                  <select v-model="form.apiType" class="select">
                    <option v-for="type in API_TYPES" :key="type.value" :value="type.value">{{ type.label }}</option>
                  </select>
                </label>
                <label v-if="isDsh" class="field">
                  <span class="label">运行模式（Preset）</span>
                  <select v-model="form.preset" class="select">
                    <option v-for="p in presetOptions" :key="p.value" :value="p.value">{{ p.label }}</option>
                  </select>
                </label>
                <label class="field">
                  <span class="label">Base URL</span>
                  <input
                    v-model="form.baseUrl"
                    class="input"
                    :placeholder="isDsh ? 'http://192.168.1.10:3080' : 'https://api.deepseek.com/v1'"
                  />
                </label>
                <label class="field">
                  <span class="label">{{ isDsh ? 'Token' : 'API Key' }}</span>
                  <div class="key-row">
                    <input
                      v-model="form.apiKey"
                      class="input"
                      :type="showKey ? 'text' : 'password'"
                      :placeholder="isDsh ? 'DSH 的 Bearer Token' : 'sk-…（本地模型可留空）'"
                      autocomplete="off"
                    />
                    <button class="btn btn-sm" @click="showKey = !showKey">{{ showKey ? '隐藏' : '显示' }}</button>
                  </div>
                </label>
                <label v-if="!isDsh" class="field span-2">
                  <span class="label">额外请求头（JSON，可留空）</span>
                  <textarea
                    v-model="form.extraHeaders"
                    class="textarea"
                    rows="2"
                    placeholder='{"HTTP-Referer": "https://example.com"}'
                  />
                </label>
              </div>

              <div class="form-actions">
                <button class="btn btn-primary" :disabled="savingProvider" @click="saveProviderForm">
                  {{ savingProvider ? '保存中…' : '保存服务商' }}
                </button>
                <button class="btn" :disabled="testing" @click="testConnection">
                  {{ testing ? '测试中…' : '测试连接' }}
                </button>
                <button class="btn" :disabled="remoteLoading" @click="loadRemoteModels">
                  {{ remoteLoading ? '拉取中…' : '拉取模型列表' }}
                </button>
                <span v-if="testInfo" class="test-info">{{ testInfo }}</span>
                <span v-else-if="isDsh" class="test-info">
                  DSH 的模型名是 provider/model 格式，点「拉取模型列表」可直接读到所有可选模型。
                </span>
              </div>

              <hr class="divider" />

              <div class="models-head">
                <div>
                  <div class="detail-title">模型</div>
                  <div class="detail-sub">
                    {{
                      isDsh
                        ? '模型名格式 provider/model（如 opencode/deepseek-v4.1-flash）；填 auto 表示用 DSH 默认模型'
                        : '对话与改写时可随时在顶栏切换模型'
                    }}
                  </div>
                </div>
              </div>

              <div v-if="remoteList.length" class="remote-box">
                <div class="remote-title">远端可用模型（点击添加）</div>
                <div class="remote-tags">
                  <button
                    v-for="name in remoteList"
                    :key="name"
                    class="remote-tag"
                    :disabled="addingModel"
                    @click="addModel(name)"
                  >
                    ＋ {{ name }}
                  </button>
                </div>
              </div>

              <div class="model-list">
                <div v-if="!provider.models.length" class="empty-state">还没有模型，请在下方添加模型名称。</div>
                <article v-for="model in provider.models" :key="model.id" class="model-row">
                  <div class="model-main">
                    <div class="model-line">
                      <input
                        v-if="modelEdits[model.id]"
                        v-model="modelEdits[model.id].name"
                        class="input model-name"
                        @blur="saveModelRow(model.id)"
                      />
                      <span v-if="model.isDefault" class="badge badge-accent">默认</span>
                    </div>
                    <div class="model-line">
                      <input
                        v-if="modelEdits[model.id]"
                        v-model="modelEdits[model.id].displayName"
                        class="input model-display"
                        placeholder="显示名称"
                        @blur="saveModelRow(model.id)"
                      />
                    </div>
                    <div v-if="!isDsh" class="model-line">
                      <input
                        v-if="modelEdits[model.id]"
                        v-model="modelEdits[model.id].extraBody"
                        class="input model-extra"
                        placeholder="额外请求参数 JSON（可留空）"
                        title='例如 {"reasoning_effort":"none"} 可关闭商汤 / DeepSeek 模型的默认深度思考'
                        @blur="saveModelRow(model.id)"
                      />
                    </div>
                  </div>
                  <div class="model-params">
                    <label class="param">
                      <span class="label">温度</span>
                      <input
                        v-if="modelEdits[model.id]"
                        v-model.number="modelEdits[model.id].temperature"
                        class="input"
                        type="number"
                        min="0"
                        max="2"
                        step="0.1"
                        @blur="saveModelRow(model.id)"
                      />
                    </label>
                    <label class="param">
                      <span class="label">最大 tokens</span>
                      <input
                        v-if="modelEdits[model.id]"
                        v-model.number="modelEdits[model.id].maxTokens"
                        class="input"
                        type="number"
                        min="128"
                        step="128"
                        @blur="saveModelRow(model.id)"
                      />
                    </label>
                    <label class="param" title="模型的上下文窗口大小，用于计算上下文占用率；填 0 表示不显示进度条">
                      <span class="label">上下文长度</span>
                      <input
                        v-if="modelEdits[model.id]"
                        v-model.number="modelEdits[model.id].contextLength"
                        class="input"
                        type="number"
                        min="0"
                        step="1024"
                        @blur="saveModelRow(model.id)"
                      />
                    </label>
                  </div>
                  <div class="model-actions">
                    <button class="btn btn-sm" :disabled="model.isDefault" @click="setDefaultModel(model.id)">设为默认</button>
                    <button class="btn btn-sm btn-danger" @click="removeModel(model.id)">删除</button>
                  </div>
                </article>
              </div>

              <div class="add-model">
                <input
                  v-model="newModel.name"
                  class="input"
                  :placeholder="isDsh ? '如 opencode/…' : '模型名称，如 deepseek-chat'"
                />
                <input v-model="newModel.displayName" class="input" placeholder="显示名称（可留空）" />
                <label class="param">
                  <span class="label">温度</span>
                  <input v-model.number="newModel.temperature" class="input" type="number" min="0" max="2" step="0.1" />
                </label>
                <label class="param">
                  <span class="label">最大 tokens</span>
                  <input v-model.number="newModel.maxTokens" class="input" type="number" min="128" step="128" />
                </label>
                <button class="btn btn-primary" :disabled="addingModel || !newModel.name.trim()" @click="addModel()">
                  ＋ 添加
                </button>
              </div>

              <div v-if="formError" class="form-error">{{ formError }}</div>
              <div v-else-if="flashMessage" class="form-ok">{{ flashMessage }}</div>
            </template>
          </section>
          </template>

          <section v-else-if="activeTab === 'editor'" class="editor-settings">
            <div class="editor-section-head">
              <div class="editor-section-title">Vim 编辑模式</div>
              <div class="editor-section-sub">
                正文、标题、摘要、大纲、写作风格等编辑区都支持 Vim 键位。每个编辑区右上角有一个开关，
                可单独在「普通输入」与「Vim 模式」之间切换，选择会按编辑区记住。
              </div>
            </div>

            <div class="editor-option">
              <div class="editor-option-main">
                <div class="editor-option-title">新编辑区默认开启 Vim</div>
                <div class="editor-option-desc">
                  打开后，尚未单独设置过的编辑区会默认进入 Vim 模式；已单独切换过的编辑区不受影响。
                </div>
              </div>
              <button
                type="button"
                class="opt-switch"
                :class="{ on: vim.defaultEnabled }"
                role="switch"
                :aria-checked="vim.defaultEnabled"
                aria-label="新编辑区默认开启 Vim"
                @click="vim.setDefault(!vim.defaultEnabled)"
              >
                <span class="opt-switch-knob"></span>
                <span class="opt-switch-text">{{ vim.defaultEnabled ? '开' : '关' }}</span>
              </button>
            </div>

            <div class="editor-help">
              <div class="editor-help-title">常用键位</div>
              <ul class="editor-help-list">
                <li><code>i</code> 进入插入模式，<code>Esc</code> 回到普通模式</li>
                <li><code>h j k l</code> 移动光标，<code>0 / $ / w / b</code> 行首行尾、按词跳</li>
                <li><code>dd</code> 删除整行，<code>yy / p</code> 复制粘贴，<code>u</code> 撤销</li>
                <li><code>o / O</code> 下方 / 上方新开一行，<code>v / V</code> 字符 / 行可视模式</li>
                <li>标题等单行输入里不会插入换行；选中文字会弹出「改写 / 继续追问」气泡</li>
              </ul>
              <div class="editor-help-note">
                关闭 Vim 后该编辑区回到普通输入框，所有已有内容都会原样保留。
              </div>
            </div>
          </section>
          <UsagePanel v-else class="usage-view" />
        </div>

        <footer class="modal-foot">
          <span class="build-stamp">构建于 {{ buildTime }}</span>
          <span class="hint">提示：添加模型后，可在顶栏下拉框中切换当前使用的模型。</span>
          <button class="btn" @click="close">关闭</button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.model-extra {
  font-size: 11px;
  font-family: var(--font-mono, ui-monospace, monospace);
}
.tag-dsh {
  margin-left: 6px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  vertical-align: 1px;
}
.form-grid .select {
  font-size: 12.5px;
}
.head-tabs {
  display: flex;
  gap: 6px;
  margin-left: auto;
  margin-right: 10px;
}
.usage-view {
  grid-column: 1 / -1;
  min-width: 0;
}
.editor-settings {
  grid-column: 1 / -1;
  min-width: 0;
  padding: 22px 26px 30px;
  overflow-y: auto;
}
.editor-section-head {
  margin-bottom: 18px;
}
.editor-section-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--ink);
}
.editor-section-sub {
  margin-top: 5px;
  max-width: 640px;
  font-size: 12px;
  line-height: 1.8;
  color: var(--muted);
}
.editor-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  padding: 14px 16px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-2);
}
.editor-option-main {
  min-width: 0;
}
.editor-option-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-soft);
}
.editor-option-desc {
  margin-top: 4px;
  max-width: 520px;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--muted);
}
.opt-switch {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 76px;
  padding: 5px 10px 5px 6px;
  border: 1px solid var(--border-strong);
  border-radius: 999px;
  background: var(--surface-3);
  color: var(--muted);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.opt-switch-knob {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--surface);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18);
  transition: transform 0.14s ease;
}
.opt-switch.on {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}
.opt-switch.on .opt-switch-knob {
  transform: translateX(2px);
  background: var(--accent);
}
.editor-help {
  margin-top: 18px;
  padding: 14px 18px;
  border-left: 3px solid var(--accent-2);
  border-radius: 0 10px 10px 0;
  background: var(--accent-2-soft);
}
.editor-help-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-soft);
}
.editor-help-list {
  margin: 8px 0 0;
  padding-left: 18px;
  font-size: 11.5px;
  line-height: 2;
  color: var(--ink-soft);
}
.editor-help-list code {
  padding: 1px 5px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--surface);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
}
.editor-help-note {
  margin-top: 8px;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--muted);
}
.settings-modal {
  max-width: 900px;
}
.modal-sub {
  margin-top: 4px;
  font-size: 11.5px;
  color: var(--muted);
}

.settings-body {
  display: grid;
  grid-template-columns: 232px minmax(0, 1fr);
  min-height: 0;
  flex: 1;
  overflow: hidden;
}

.provider-list {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid var(--border);
  background: var(--surface-2);
}
.list-head {
  padding: 10px 14px 6px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--muted);
  letter-spacing: 0.06em;
}
.providers {
  flex: 1;
  min-height: 80px;
  padding: 0 8px;
}
.provider-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  padding: 8px 10px;
  margin-bottom: 4px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  text-align: left;
}
.provider-item:hover {
  background: var(--surface-3);
}
.provider-item.active {
  border-color: var(--accent);
  background: var(--accent-soft);
}
.provider-name {
  font-size: 13px;
  color: var(--ink);
}
.provider-item.active .provider-name {
  color: var(--accent);
}
.provider-meta {
  font-size: 11px;
  color: var(--muted);
}

.new-provider {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px 12px;
  border-top: 1px solid var(--border);
}
.new-provider .select,
.new-provider .input {
  height: 30px;
  font-size: 12px;
}
.preset-hint {
  margin: -2px 0 2px;
  font-size: 11px;
}
.build-stamp {
  margin-right: auto;
  font-size: 10.5px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.provider-detail {
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 16px 18px 18px;
  overflow-y: auto;
}
.detail-empty {
  margin: auto;
}
.detail-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.detail-title {
  font-size: 14px;
  font-weight: 600;
}
.detail-sub {
  margin-top: 3px;
  font-size: 11.5px;
  color: var(--muted);
}

.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 12px;
}
.field {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.span-2 {
  grid-column: span 2;
}
.key-row {
  display: flex;
  gap: 6px;
}
.key-row .input {
  flex: 1;
}
.form-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}
.test-info {
  font-size: 12px;
  color: var(--accent-2);
  line-height: 1.5;
}

.models-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}

.remote-box {
  margin-bottom: 12px;
  padding: 10px 12px;
  border: 1px dashed var(--border-strong);
  border-radius: 9px;
  background: var(--surface-2);
}
.remote-title {
  margin-bottom: 8px;
  font-size: 11.5px;
  color: var(--muted);
}
.remote-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  max-height: 132px;
  overflow-y: auto;
}
.remote-tag {
  padding: 3px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  font-size: 11.5px;
  color: var(--ink-soft);
}
.remote-tag:hover {
  border-color: var(--accent);
  color: var(--accent);
}

.model-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.model-row {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface-2);
}
.model-main {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.model-line {
  display: flex;
  align-items: center;
  gap: 6px;
}
.model-name {
  height: 28px;
  font-size: 12.5px;
  padding: 0 8px;
}
.model-display {
  height: 26px;
  font-size: 11.5px;
  padding: 0 8px;
}
.model-params {
  display: flex;
  gap: 8px;
}
.model-params .param {
  flex: 1 1 0;
}
.model-params .param:last-child {
  flex: 1.25 1 0;
}
.param {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.param .label {
  margin: 0;
  font-size: 10.5px;
}
.param .input {
  height: 28px;
  padding: 0 6px;
  font-size: 12px;
}
.model-actions {
  display: flex;
  gap: 4px;
}

.add-model {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr) 76px 96px auto;
  align-items: end;
  gap: 8px;
  margin-top: 12px;
  padding: 12px;
  border: 1px dashed var(--border-strong);
  border-radius: 9px;
}
.add-model .input {
  height: 30px;
  font-size: 12px;
}
.add-model .param .label {
  margin-bottom: 4px;
}

.form-error,
.form-ok {
  margin-top: 12px;
  font-size: 12px;
  line-height: 1.5;
}
.form-error {
  color: var(--danger);
}
.form-ok {
  color: var(--success);
}

@media (max-width: 860px) {
  .settings-body {
    grid-template-columns: 1fr;
  }
  .provider-list {
    border-right: none;
    border-bottom: 1px solid var(--border);
    max-height: 220px;
  }
  .form-grid,
  .add-model,
  .model-row {
    grid-template-columns: 1fr;
  }
  .span-2 {
    grid-column: span 1;
  }
}
</style>
