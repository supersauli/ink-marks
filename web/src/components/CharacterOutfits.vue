<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Character, CharacterOutfit } from '../api/types'
import { useNovelStore } from '../stores/novel'

const props = defineProps<{ character: Character }>()
const novel = useNovelStore()

const outfits = computed(() => props.character.outfits ?? [])
const current = computed(() => props.character.currentOutfit ?? null)
const images = computed(() => props.character.images ?? [])

const form = ref({
  id: '',
  name: '',
  period: '',
  chapterId: '',
  imageId: '',
  description: ''
})
const formOpen = ref(false)
const busy = ref(false)
const error = ref('')
const lightbox = ref<CharacterOutfit | null>(null)

function openNew() {
  form.value = { id: '', name: '', period: '', chapterId: '', imageId: '', description: '' }
  error.value = ''
  formOpen.value = true
}

function openEdit(outfit: CharacterOutfit) {
  form.value = {
    id: outfit.id,
    name: outfit.name,
    period: outfit.period,
    chapterId: outfit.chapterId ?? '',
    imageId: outfit.imageId ?? '',
    description: outfit.description
  }
  error.value = ''
  formOpen.value = true
}

function closeForm() {
  formOpen.value = false
}

async function save() {
  const payload = {
    name: form.value.name.trim() || '新服装',
    description: form.value.description.trim(),
    period: form.value.period.trim(),
    chapterId: form.value.chapterId || null,
    imageId: form.value.imageId || null
  }
  busy.value = true
  try {
    if (form.value.id) await novel.updateCharacterOutfit(form.value.id, payload)
    else await novel.addCharacterOutfit(props.character.id, payload)
    formOpen.value = false
  } catch (err) {
    error.value = err instanceof Error ? err.message : '保存失败'
  } finally {
    busy.value = false
  }
}

async function remove(outfit: CharacterOutfit) {
  if (!window.confirm(`删除服装「${outfit.name || '未命名服装'}」？`)) return
  busy.value = true
  try {
    await novel.deleteCharacterOutfit(outfit.id)
  } finally {
    busy.value = false
  }
}

function anchor(outfit: CharacterOutfit) {
  const chapter = novel.chapters.find((item) => item.id === outfit.chapterId)
  if (chapter) return chapter.title
  return outfit.period || '全书通用'
}

function imageLabel(imageId: string) {
  const image = images.value.find((item) => item.id === imageId)
  if (!image) return '未选择'
  return image.name || (image.source === 'ai' ? 'AI 生成' : image.kind === 'avatar' ? '头像' : image.kind === 'portrait' ? '立绘' : '图库图片')
}
</script>

<template>
  <section class="outfit-section">
    <div class="section-bar">
      <span class="section-title">服装变化</span>
      <span class="section-hint">一条记录 = 从某章起生效的一套穿着，写作时自动按当前章节取用</span>
      <button class="btn btn-sm" :disabled="busy" @click="openNew">＋ 添加服装</button>
    </div>

    <div v-if="current" class="outfit-current">
      <img v-if="current.imageUrl" :src="current.imageUrl" :alt="current.name" />
      <div class="cur-text">
        <div class="cur-head">
          <span class="cur-tag">当前穿着</span>
          <strong>{{ current.name || '未命名服装' }}</strong>
          <span class="cur-anchor">{{ anchor(current) }}</span>
        </div>
        <p v-if="current.description" class="cur-desc">{{ current.description }}</p>
      </div>
    </div>

    <form v-if="formOpen" class="outfit-form" @submit.prevent="save">
      <div class="form-row">
        <label class="form-field">
          <span>服装名称</span>
          <input v-model="form.name" placeholder="如「玄色劲装」「青衫布履」" />
        </label>
        <label class="form-field">
          <span>生效章节</span>
          <select v-model="form.chapterId">
            <option value="">全书通用</option>
            <option v-for="chapter in novel.chapters" :key="chapter.id" :value="chapter.id">{{ chapter.title }}</option>
          </select>
        </label>
        <label class="form-field">
          <span>或写时期文字</span>
          <input v-model="form.period" placeholder="如「第 12 章」「三年后」" />
        </label>
        <label class="form-field">
          <span>关联图片</span>
          <select v-model="form.imageId">
            <option value="">不关联</option>
            <option v-for="image in images" :key="image.id" :value="image.id">{{ imageLabel(image.id) }}</option>
          </select>
        </label>
      </div>
      <label class="form-field">
        <span>穿着描述</span>
        <textarea v-model="form.description" rows="3" placeholder="颜色、款式、材质、配件、破损状态……会写进 AI 上下文"></textarea>
      </label>
      <div class="form-actions">
        <button class="btn btn-sm btn-primary" type="submit" :disabled="busy">保存</button>
        <button class="btn btn-sm" type="button" :disabled="busy" @click="closeForm">取消</button>
        <span v-if="error" class="form-error">{{ error }}</span>
      </div>
    </form>

    <div v-if="!outfits.length" class="outfit-empty">
      还没有服装记录。点「添加服装」写下第一套穿着；之后换装只要再添一条并指定生效章节。
    </div>

    <div v-else class="outfit-list">
      <div v-for="outfit in outfits" :key="outfit.id" class="outfit-item" :class="{ 'is-current': current?.id === outfit.id }">
        <button v-if="outfit.imageUrl" class="outfit-thumb" title="查看大图" @click="lightbox = outfit">
          <img :src="outfit.imageUrl" :alt="outfit.name" />
        </button>
        <span v-else class="outfit-thumb is-placeholder">{{ outfit.name.slice(0, 1) || '衣' }}</span>
        <div class="outfit-body">
          <div class="outfit-head">
            <strong>{{ outfit.name || '未命名服装' }}</strong>
            <span class="outfit-anchor">{{ anchor(outfit) }}</span>
            <span v-if="current?.id === outfit.id" class="outfit-badge">当前</span>
          </div>
          <p class="outfit-desc">{{ outfit.description || '未填写穿着描述' }}</p>
        </div>
        <div class="outfit-actions">
          <button class="mini" :disabled="busy" @click="openEdit(outfit)">编辑</button>
          <button class="mini danger" :disabled="busy" @click="remove(outfit)">✕</button>
        </div>
      </div>
    </div>
  </section>

  <Teleport to="body">
    <div v-if="lightbox" class="outfit-lightbox" @click="lightbox = null">
      <button class="lightbox-close" title="关闭" @click="lightbox = null">✕</button>
      <img :src="lightbox.imageUrl" :alt="lightbox.name" @click.stop />
      <div class="lightbox-meta" @click.stop>
        <strong>{{ lightbox.name || '未命名服装' }}</strong>
        <span>{{ anchor(lightbox) }}</span>
        <p v-if="lightbox.description">{{ lightbox.description }}</p>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.outfit-section {
  padding: 4px 0 12px;
}
.outfit-current {
  display: flex;
  gap: 12px;
  align-items: center;
  padding: 10px 12px;
  margin-bottom: 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-2);
}
.outfit-current img {
  width: 56px;
  height: 72px;
  object-fit: cover;
  border-radius: 6px;
  border: 1px solid var(--border);
}
.cur-text {
  flex: 1;
  min-width: 0;
}
.cur-head {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: baseline;
}
.cur-tag {
  font-size: 11px;
  color: var(--accent);
}
.cur-anchor,
.outfit-anchor {
  font-size: 12px;
  color: var(--muted);
}
.cur-desc,
.outfit-desc {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--muted);
}
.outfit-form {
  padding: 12px;
  margin-bottom: 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-2);
}
.form-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
  margin-bottom: 10px;
}
.form-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.form-field > span {
  font-size: 12px;
  color: var(--muted);
}
.form-field input,
.form-field select,
.form-field textarea {
  width: 100%;
}
.form-actions {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-top: 10px;
}
.form-error {
  font-size: 12px;
  color: var(--danger, #d84b4b);
}
.outfit-empty {
  padding: 18px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--muted);
  text-align: center;
  border: 1px dashed var(--border);
  border-radius: 10px;
}
.outfit-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.outfit-item {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-2);
}
.outfit-item.is-current {
  border-color: var(--accent);
}
.outfit-thumb {
  flex: 0 0 48px;
  width: 48px;
  height: 64px;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface-3);
  cursor: pointer;
}
.outfit-thumb.is-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted);
  cursor: default;
}
.outfit-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.outfit-body {
  flex: 1;
  min-width: 0;
}
.outfit-head {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: baseline;
}
.outfit-badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent);
  color: var(--surface);
}
.outfit-actions {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.outfit-lightbox {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 48px;
  background: rgba(12, 12, 12, 0.88);
  cursor: zoom-out;
}
.outfit-lightbox img {
  max-width: min(92vw, 900px);
  max-height: 76vh;
  object-fit: contain;
  border-radius: 8px;
  cursor: default;
}
.lightbox-close {
  position: absolute;
  top: 20px;
  right: 24px;
  padding: 6px 10px;
  border: 1px solid rgba(255, 255, 255, 0.4);
  border-radius: 6px;
  background: transparent;
  color: #fff;
  cursor: pointer;
}
.lightbox-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: center;
  color: rgba(255, 255, 255, 0.85);
  cursor: default;
}
.lightbox-meta p {
  max-width: 620px;
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: rgba(255, 255, 255, 0.7);
  text-align: center;
}
</style>
