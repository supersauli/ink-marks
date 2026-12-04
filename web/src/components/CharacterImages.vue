<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Character, CharacterImage } from '../api/types'
import { useNovelStore } from '../stores/novel'
import { compressImageFile, isUsableImageUrl } from '../utils/image'

const props = defineProps<{ character: Character }>()
const novel = useNovelStore()

const avatarInput = ref<HTMLInputElement | null>(null)
const portraitInput = ref<HTMLInputElement | null>(null)
const galleryInput = ref<HTMLInputElement | null>(null)
const url = ref('')
const urlName = ref('')
const urlKind = ref<'avatar' | 'portrait' | 'gallery'>('gallery')
const lightbox = ref<CharacterImage | null>(null)
const busy = ref(false)
const error = ref('')

const images = computed(() => props.character.images ?? [])
const avatar = computed(
  () => images.value.find((image) => image.id === props.character.avatarImageId) ?? images.value.find((image) => image.kind === 'avatar') ?? null
)
const portrait = computed(
  () => images.value.find((image) => image.id === props.character.portraitImageId) ?? images.value.find((image) => image.kind === 'portrait') ?? null
)
const gallery = computed(() => images.value.filter((image) => image.id !== avatar.value?.id && image.id !== portrait.value?.id))

function pick(event: Event) {
  return (event.target as HTMLInputElement).files?.[0] ?? null
}

async function upload(event: Event, target: 'avatar' | 'portrait' | 'gallery') {
  const file = pick(event)
  if (!file) return
  const input = event.target as HTMLInputElement
  busy.value = true
  try {
    const maxEdge = target === 'avatar' ? 384 : 900
    const compressed = await compressImageFile(file, maxEdge)
    await novel.addCharacterImage(props.character.id, {
      url: compressed.url,
      kind: target,
      source: 'upload',
      name: file.name.slice(0, 120)
    })
  } catch (err) {
    error.value = `图片处理失败：${err instanceof Error ? err.message : '未知错误'}`
  } finally {
    input.value = ''
    busy.value = false
  }
}

async function addUrl() {
  const value = url.value.trim()
  if (!isUsableImageUrl(value)) return
  busy.value = true
  try {
    await novel.addCharacterImage(props.character.id, {
      url: value,
      kind: urlKind.value,
      source: 'url',
      name: urlName.value.trim().slice(0, 120) || '图片链接'
    })
    url.value = ''
    urlName.value = ''
  } finally {
    busy.value = false
  }
}

async function setPrimary(image: CharacterImage, target: 'avatar' | 'portrait') {
  busy.value = true
  try {
    if (target === 'avatar') await novel.setCharacterAvatar(props.character.id, image.id)
    else await novel.setCharacterPortrait(props.character.id, image.id)
  } finally {
    busy.value = false
  }
}

async function remove(image: CharacterImage) {
  if (!window.confirm(`删除图片「${image.name || '未命名图片'}」？`)) return
  busy.value = true
  try {
    await novel.deleteCharacterImage(image.id)
    if (lightbox.value?.id === image.id) lightbox.value = null
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="media-block">
    <input ref="avatarInput" class="hidden-file" type="file" accept="image/*" @change="upload($event, 'avatar')" />
    <input ref="portraitInput" class="hidden-file" type="file" accept="image/*" @change="upload($event, 'portrait')" />
    <input ref="galleryInput" class="hidden-file" type="file" accept="image/*" multiple @change="upload($event, 'gallery')" />

    <div class="media-main">
      <div class="media-slot">
        <span class="media-label">头像</span>
        <button
          class="media-preview is-avatar"
          :title="avatar ? '查看头像大图' : '上传头像'"
          :disabled="busy"
          @click="avatar ? (lightbox = avatar) : avatarInput?.click()"
        >
          <img v-if="avatar" :src="avatar.url" :alt="character.name" />
          <span v-else class="media-plus">＋</span>
        </button>
        <button class="mini" :disabled="busy" @click="avatarInput?.click()">替换</button>
      </div>

      <div class="media-slot">
        <span class="media-label">立绘</span>
        <button
          class="media-preview is-portrait"
          :title="portrait ? '查看立绘大图' : '上传立绘'"
          :disabled="busy"
          @click="portrait ? (lightbox = portrait) : portraitInput?.click()"
        >
          <img v-if="portrait" :src="portrait.url" :alt="character.name" />
          <span v-else class="media-plus">＋</span>
        </button>
        <button class="mini" :disabled="busy" @click="portraitInput?.click()">替换</button>
      </div>

      <div class="media-tip">
        <strong>角色形象</strong>
        <span>头像用于列表与登场角色；立绘用于角色面板和正文查看。</span>
        <span>本地上传会自动压缩；AI 生成的图可以在对话里让我写入图库。</span>
      </div>
    </div>

    <div class="media-add">
      <input v-model="url" class="url-input" placeholder="粘贴图片链接（http(s) 或 data:image/…）" />
      <input v-model="urlName" class="url-name" placeholder="备注名，可留空" />
      <select v-model="urlKind" class="url-kind">
        <option value="gallery">图库</option>
        <option value="avatar">设为头像</option>
        <option value="portrait">设为立绘</option>
      </select>
      <button class="btn btn-sm" :disabled="busy || !isUsableImageUrl(url)" @click="addUrl">添加链接</button>
      <button class="btn btn-sm" :disabled="busy" @click="galleryInput?.click()">批量上传</button>
    </div>
    <p v-if="error" class="media-error">{{ error }}</p>

    <div v-if="gallery.length" class="gallery-list">
      <div v-for="image in gallery" :key="image.id" class="gallery-item">
        <button class="gallery-thumb" :title="image.name || '查看图片'" @click="lightbox = image">
          <img :src="image.url" :alt="image.name || '角色图片'" />
        </button>
        <div class="gallery-name">{{ image.name || (image.source === 'ai' ? 'AI 生成' : image.source === 'url' ? '图片链接' : '本地图片') }}</div>
        <div class="gallery-actions">
          <button class="mini" title="设为头像" :disabled="busy" @click="setPrimary(image, 'avatar')">头像</button>
          <button class="mini" title="设为立绘" :disabled="busy" @click="setPrimary(image, 'portrait')">立绘</button>
          <button class="mini danger" title="删除" :disabled="busy" @click="remove(image)">✕</button>
        </div>
      </div>
    </div>
  </section>

  <Teleport to="body">
    <div v-if="lightbox" class="image-lightbox" @click="lightbox = null">
      <button class="lightbox-close" title="关闭" @click="lightbox = null">✕</button>
      <img :src="lightbox.url" :alt="lightbox.name || '角色图片'" @click.stop />
      <div class="lightbox-meta" @click.stop>{{ lightbox.name || '角色图片' }} · {{ lightbox.source }}</div>
    </div>
  </Teleport>
</template>

<style scoped>
.media-block {
  padding: 12px 0 18px;
  border-bottom: 1px solid var(--border);
}
.media-main {
  display: flex;
  align-items: flex-start;
  gap: 18px;
}
.media-slot {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}
.media-label {
  font-size: 12px;
  color: var(--muted);
}
.media-preview {
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  padding: 0;
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--muted);
  cursor: pointer;
}
.media-preview.is-avatar {
  width: 64px;
  height: 64px;
  border-radius: 50%;
}
.media-preview.is-portrait {
  width: 84px;
  height: 112px;
  border-radius: 8px;
}
.media-preview img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.media-plus {
  font-size: 20px;
}
.media-tip {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 4px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--muted);
}
.media-tip strong {
  font-size: 13px;
  font-weight: 500;
  color: var(--text);
}
.media-add {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}
.url-input {
  flex: 1 1 280px;
  min-width: 0;
}
.url-name {
  flex: 0 1 160px;
  min-width: 0;
}
.url-kind {
  flex: 0 0 auto;
}
.hidden-file {
  display: none;
}
.media-error {
  margin: 10px 0 0;
  font-size: 12px;
  color: var(--danger, #d84b4b);
}
.gallery-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(116px, 1fr));
  gap: 10px;
  margin-top: 14px;
}
.gallery-item {
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-2);
}
.gallery-thumb {
  width: 100%;
  height: 84px;
  padding: 0;
  overflow: hidden;
  border: 0;
  border-radius: 6px;
  background: var(--surface-3);
  cursor: pointer;
}
.gallery-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.gallery-name {
  margin: 6px 0;
  overflow: hidden;
  font-size: 12px;
  color: var(--muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gallery-actions {
  display: flex;
  gap: 4px;
}
.gallery-actions .mini {
  flex: 1;
}
.image-lightbox {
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
.image-lightbox img {
  max-width: min(92vw, 900px);
  max-height: 82vh;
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
  font-size: 12px;
  color: rgba(255, 255, 255, 0.7);
}
</style>
