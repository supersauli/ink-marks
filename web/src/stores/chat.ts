import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { api, streamChat } from '../api/client'
import type { ChatMessage, UsageStats } from '../api/types'
import { useSettingsStore } from './settings'
import { useNovelStore } from './novel'
import { parseAgentReply, executeRead, snapshotOf, stripProtocol, type AgentAction } from '../utils/agentTools'

// 读动作自动回填，最多三轮；防止模型在「要数据」上无限打转
const MAX_TOOL_ROUNDS = 3

// 对话条目：actions 只活在当前会话里，不落库（刷新后待确认卡片会消失）
type ChatEntry = ChatMessage & { actions?: AgentAction[] }

export const useChatStore = defineStore('chat', () => {
  const messages = ref<ChatEntry[]>([])
  const sending = ref(false)
  const thinking = ref('')
  const status = ref('')
  const error = ref('')
  const CHAT_OPEN_KEY = 'moji:chat-open'
  const open = ref(localStorage.getItem(CHAT_OPEN_KEY) !== '0')
  watch(open, (value) => {
    try {
      localStorage.setItem(CHAT_OPEN_KEY, value ? '1' : '0')
    } catch {
      /* 忽略存储失败 */
    }
  })
  const projectId = ref('')
  const draft = ref('')
  let controller: AbortController | null = null

  const visibleMessages = computed(() => messages.value.filter((message) => message.role !== 'system'))
  const lastAssistant = computed(() => [...messages.value].reverse().find((message) => message.role === 'assistant') ?? null)

  async function load(pid: string) {
    projectId.value = pid
    error.value = ''
    if (!pid) {
      messages.value = []
      return
    }
    try {
      messages.value = await api.listChatMessages(pid)
    } catch (err) {
      error.value = (err as Error).message
    }
  }

  function toggle() {
    open.value = !open.value
  }

  async function send(text: string, systemPrompt: string | null) {
    const content = text.trim()
    if (!content || sending.value) return
    const settings = useSettingsStore()
    const model = settings.currentModel
    if (!model) {
      error.value = '还没有可用的模型，请先在右上角「设置」中添加服务商与模型。'
      return
    }
    const pid = projectId.value
    if (!pid) {
      error.value = '请先打开一个作品。'
      return
    }

    error.value = ''
    const userMessage: ChatMessage = {
      id: `local-user-${Date.now()}`,
      projectId: pid,
      role: 'user',
      content,
      modelName: null,
      createdAt: new Date().toISOString()
    }
    messages.value.push(userMessage)
    api
      .saveChatMessage({ projectId: pid, role: 'user', content })
      .then((saved) => {
        userMessage.id = saved.id
      })
      .catch(() => {
        /* 本地消息已展示，忽略持久化失败 */
      })

    const assistant: ChatMessage = {
      id: `local-assistant-${Date.now()}`,
      projectId: pid,
      role: 'assistant',
      content: '',
      modelName: model.name,
      usage: null,
      createdAt: new Date().toISOString()
    }
    messages.value.push(assistant)
    const index = messages.value.length - 1

    const history = messages.value
      .slice(0, index)
      .filter((message) => message.content.trim() && message.role !== 'system')
      .slice(-12)
      .map((message) => ({ role: message.role, content: message.content }))

    const payloadMessages: Array<{ role: string; content: string }> = []
    if (systemPrompt) payloadMessages.push({ role: 'system', content: systemPrompt })
    payloadMessages.push(...history)

    // 快照用于执行读动作、生成改动对比；取发送时刻的状态，避免流式过程中被本地编辑干扰
    const novel = useNovelStore()
    const snapshot = snapshotOf({
      projectId: pid,
      project: novel.project,
      outlines: novel.outlines,
      chapters: novel.chapters,
      characters: novel.characters,
      items: novel.items,
      templates: novel.templates,
      notes: novel.projectNotes
    })

    const working = [...payloadMessages]
    sending.value = true
    thinking.value = ''
    status.value = ''
    controller = new AbortController()
    let usage: UsageStats | null = null
    try {
      for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
        let raw = ''
        const target = messages.value[index]
        if (target) target.content = ''
        await streamChat(
          { modelId: model.id, messages: working, projectId: pid, scene: 'chat' },
          {
            onDelta: (delta) => {
              if (projectId.value !== pid) return
              raw += delta
              const current = messages.value[index]
              if (current) current.content = stripProtocol(raw)
            },
            onReasoning: (delta) => {
              if (projectId.value !== pid) return
              thinking.value += delta
            },
            onUsage: (value) => {
              usage = value
              if (projectId.value !== pid) return
              const current = messages.value[index]
              if (current) current.usage = value
            }
          },
          controller.signal
        )

        const parsed = parseAgentReply(raw)

        // 读动作：立刻执行，把真实数据回填，再让模型继续
        if (parsed.tool) {
          if (round === MAX_TOOL_ROUNDS) {
            error.value = '模型连续多次请求读取数据，没有得出结论，请把问题拆小一点再问。'
            break
          }
          status.value = `正在读取${parsed.tool.resource === 'character' ? '角色' : '作品'}数据…`
          const result = await executeRead(parsed.tool, snapshot)
          working.push({ role: 'assistant', content: raw })
          working.push({
            role: 'user',
            content: `【工具结果：${parsed.tool.tool} ${parsed.tool.resource}】\n${result}\n\n以上是作品里的真实数据。需要改动就按要求输出动作 JSON，不需要就正常回答作者。`
          })
          status.value = ''
          continue
        }

        const current = messages.value[index]
        if (current) {
          if (parsed.actions?.length) {
            current.content = parsed.text || parsed.reply || `准备修改 ${parsed.actions.length} 处内容，确认后应用。`
            current.actions = parsed.actions
          } else {
            current.content = parsed.text || stripProtocol(raw)
          }
        }
        if (parsed.invalid) error.value = parsed.invalid
        break
      }
    } catch (err) {
      const message = err as Error
      if (message.name !== 'AbortError') {
        error.value = message.message
      }
    } finally {
      sending.value = false
      thinking.value = ''
      status.value = ''
      controller = null
      if (projectId.value !== pid) return
      const finalMessage = messages.value[index]
      const finalContent = finalMessage?.content ?? ''
      if (!finalContent.trim() && !finalMessage?.actions?.length) {
        messages.value.splice(index, 1)
      } else if (finalContent.trim()) {
        api
          .saveChatMessage({ projectId: pid, role: 'assistant', content: finalContent, modelName: model.name, usage })
          .then((saved) => {
            const target = messages.value[index]
            if (target) target.id = saved.id
          })
          .catch(() => {
            /* 忽略 */
          })
      }
    }
  }

  function stop() {
    controller?.abort()
  }

  async function clear() {
    const pid = projectId.value
    if (!pid) return
    try {
      await api.clearChatMessages(pid)
      messages.value = []
      error.value = ''
    } catch (err) {
      error.value = (err as Error).message
    }
  }

  return {
    messages,
    visibleMessages,
    lastAssistant,
    sending,
    thinking,
    status,
    error,
    open,
    projectId,
    draft,
    load,
    send,
    stop,
    clear,
    toggle
  }
})
