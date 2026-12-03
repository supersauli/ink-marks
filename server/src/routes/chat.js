import { Router } from 'express'
import { db } from '../db.js'
import { mapChatMessage } from '../mappers.js'
import { newId, now, str, int, parseObj } from '../util.js'
import { attachContext, attachTiming, estimateUsage, guessContextLength, normalizeUsage } from '../usage.js'
import { buildHeaders, resolveEndpoint } from '../llm.js'
import { DshError, buildPrompt, callDshExpand, dshConfig, normalizeDshModel, normalizeMessages } from '../dsh.js'

const router = Router()
const SCENES = new Set(['chat', 'refine', 'append', 'summary', 'outline', 'other'])

// 写入一条用量流水：DSH 通道与 OpenAI 兼容通道共用
async function logUsage({ projectId, scene, modelName, providerName, usage }) {
  await db.prepare(
    `INSERT INTO llm_usage_logs
     (id, project_id, scene, model_name, provider_name, prompt_tokens, completion_tokens, total_tokens,
      cache_hit_tokens, cache_miss_tokens, cache_hit_rate, context_length, context_used, context_rate,
      duration_ms, first_token_ms, estimated, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    newId(),
    projectId || null,
    scene,
    modelName || null,
    providerName ?? '',
    usage.promptTokens,
    usage.completionTokens,
    usage.totalTokens,
    usage.cacheHitTokens,
    usage.cacheMissTokens,
    usage.cacheHitRate,
    usage.contextLength,
    usage.contextUsed,
    usage.contextRate,
    usage.durationMs,
    usage.firstTokenMs,
    usage.estimated ? 1 : 0,
    now()
  )
}

// 服务商被配置成 api_type = 'dsh' 时，优先用它的地址 / Token / 模型名覆盖全局配置
function dshOptionsFor(row) {
  const fromProvider = row?.api_type === 'dsh'
  return dshConfig({
    baseUrl: fromProvider ? row.base_url : '',
    token: fromProvider ? row.api_key : '',
    model: fromProvider ? normalizeDshModel(row.name) : '',
    preset: fromProvider ? str(row.preset) : ''
  })
}

function buildDshUsage({ messages, text, row, modelName, durationMs, upstreamUsage }) {
  const contextLength = int(row?.context_length, 0) || guessContextLength(modelName)
  const reserved = int(row?.max_tokens, 0)
  return attachTiming(
    attachContext(normalizeUsage(upstreamUsage, { messages, completionText: text }), contextLength, reserved),
    { durationMs, firstTokenMs: null }
  )
}

async function loadChatModel(modelId) {
  if (!modelId) return null
  return await db
    .prepare(
      `SELECT m.*, p.base_url, p.api_key, p.extra_headers, p.api_type, p.preset, p.name AS provider_name
       FROM models m JOIN providers p ON p.id = m.provider_id WHERE m.id = ?`
    )
    .get(modelId)
}

// DSH 通道：上游是非流式的，一次返回完整结果。
// 为了不破坏前端已实现的 SSE 协议，这里仍然按 SSE 下发：一次性吐 delta，再补 usage 与 done。
async function handleDshStream(res, { list, prompt, config, modelName, projectId, scene, row, workspace, preset }) {
  const startedAt = Date.now()
  const controller = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) controller.abort()
  })

  res.status(200)
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  if (typeof res.flushHeaders === 'function') res.flushHeaders()

  const send = (payload) => {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(payload)}\n\n`)
  }
  // 等待 DSH 生成期间没有任何字节下发，心跳避免中间代理按空闲超时断开
  const heartbeat = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n')
  }, 15000)

  try {
    const result = await callDshExpand({ prompt, model: config.model, config, workspace, preset, signal: controller.signal })
    send({ delta: result.text })
    const usage = buildDshUsage({
      messages: list,
      text: result.text,
      row,
      modelName,
      durationMs: Date.now() - startedAt,
      upstreamUsage: result.usage
    })
    try {
      await logUsage({ projectId, scene, modelName, providerName: row?.provider_name || 'DSH（api-expand）', usage })
    } catch (error) {
      console.error('[usage] 记录 DSH 调用用量失败：', error.message)
    }
    send({ usage })
    send({ done: true, ok: true })
  } catch (error) {
    if (error.code === 'dsh_aborted' || controller.signal.aborted) {
      // 客户端主动断开，不再写响应
    } else {
      send({ error: error instanceof DshError ? error.message : `DSH 调用失败：${error.message}` })
      send({ done: true, ok: false })
    }
  } finally {
    clearInterval(heartbeat)
    if (!res.writableEnded && !res.destroyed) res.end()
  }
}

router.get('/chat/messages', async (req, res) => {
  const projectId = str(req.query.projectId)
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' })
  const rows = await db.prepare('SELECT * FROM chat_messages WHERE project_id = ? ORDER BY created_at ASC').all(projectId)
  res.json(rows.map(mapChatMessage))
})

router.post('/chat/messages', async (req, res) => {
  const body = req.body ?? {}
  const projectId = str(body.projectId)
  const project = await db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)
  if (!project) return res.status(400).json({ error: '作品不存在' })
  const role = ['user', 'assistant', 'system'].includes(body.role) ? body.role : 'user'
  const content = str(body.content)
  const usageJson = body.usage && typeof body.usage === 'object' ? JSON.stringify(body.usage) : ''
  const id = newId()
  const t = now()
  await db.prepare(
    'INSERT INTO chat_messages (id, project_id, role, content, model_name, usage_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(
    id,
    projectId,
    role,
    content,
    body.modelName ? str(body.modelName) : null,
    usageJson,
    t
  )
  res.status(201).json(mapChatMessage(await db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id)))
})

router.delete('/chat/messages', async (req, res) => {
  const projectId = str(req.query.projectId)
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' })
  await db.prepare('DELETE FROM chat_messages WHERE project_id = ?').run(projectId)
  res.json({ ok: true })
})

// 非流式入口：业务逻辑想直接拿「这一轮的完整结果」时用它，不必自己解析 SSE
router.post('/chat/expand', async (req, res) => {
  const body = req.body ?? {}
  const messages = normalizeMessages(body.messages)
  if (!messages.length) return res.status(400).json({ error: '消息为空' })

  const row = await loadChatModel(str(body.modelId))
  const config = dshOptionsFor(row)
  if (!config.enabled) {
    return res.status(500).json({ error: 'DSH 未配置服务地址，请设置 DSH_API_URL，或使用 api_type = dsh 的服务商' })
  }
  if (!config.token) {
    return res.status(500).json({ error: 'DSH 未配置访问令牌，请设置 DSH_API_TOKEN 或服务商的 API Key' })
  }
  const modelName = config.model || str(body.model) || row?.name || 'dsh'

  const controller = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) controller.abort()
  })

  try {
    const result = await callDshExpand({
      prompt: buildPrompt(messages),
      model: config.model,
      config,
      workspace: str(body.workspace),
      preset: str(body.preset),
      signal: controller.signal
    })
    const usage = buildDshUsage({
      messages,
      text: result.text,
      row,
      modelName,
      durationMs: result.durationMs,
      upstreamUsage: result.usage
    })
    try {
      await logUsage({
        projectId: str(body.projectId),
        scene: SCENES.has(body.scene) ? body.scene : 'other',
        modelName,
        providerName: row?.provider_name || 'DSH（api-expand）',
        usage
      })
    } catch (error) {
      console.error('[usage] 记录 DSH 调用用量失败：', error.message)
    }
    res.json({ text: result.text, model: modelName, usage, durationMs: result.durationMs })
  } catch (error) {
    if (error.code === 'dsh_aborted') return
    const status = error instanceof DshError ? error.status : 502
    res.status(status).json({ error: error.message, code: error.code || 'dsh_error' })
  }
})

router.post('/chat/stream', async (req, res) => {
  const body = req.body ?? {}
  const modelId = str(body.modelId)
  const row = await loadChatModel(modelId)

  const messages = Array.isArray(body.messages) ? body.messages : []
  if (!messages.length) return res.status(400).json({ error: '消息为空' })
  const projectId = str(body.projectId)
  const scene = SCENES.has(body.scene) ? body.scene : 'chat'

  // —— DSH（dsh-api-expand）通道：选中 dsh 服务商，或配置了 DSH_API_URL 时走这里 ——
  const dshCfg = dshOptionsFor(row)
  if (row?.api_type === 'dsh' || dshCfg.enabled) {
    if (!dshCfg.token) {
      return res.status(500).json({ error: 'DSH 未配置访问令牌，请设置 DSH_API_TOKEN 或服务商的 API Key' })
    }
    const list = normalizeMessages(messages)
    let prompt
    try {
      prompt = buildPrompt(list)
    } catch (error) {
      return res.status(error.status ?? 400).json({ error: error.message })
    }
    const modelName = dshCfg.model || str(body.model) || row?.name || 'dsh'
    return await handleDshStream(res, {
      list,
      prompt,
      config: dshCfg,
      modelName,
      projectId,
      scene,
      row,
      workspace: str(body.workspace),
      preset: str(body.preset)
    })
  }

  if (!modelId) return res.status(400).json({ error: '缺少 modelId' })
  if (!row) return res.status(400).json({ error: '模型不存在，请先在设置中配置服务商与模型' })
  const contextLength = int(row.context_length, 0) || guessContextLength(row.name)
  const maxTokens = typeof body.maxTokens === 'number' ? body.maxTokens : row.max_tokens

  let url
  try {
    url = resolveEndpoint(row.base_url, 'chat/completions')
  } catch (error) {
    return res.status(400).json({ error: error.message })
  }

  const provider = { api_key: row.api_key, extra_headers: row.extra_headers }
  const headers = buildHeaders(provider)
  const basePayload = {
    model: row.name,
    messages: messages.map((message) => ({
      role: ['system', 'assistant', 'user'].includes(message.role) ? message.role : 'user',
      content: str(message.content)
    })),
    stream: true,
    temperature: typeof body.temperature === 'number' ? body.temperature : row.temperature,
    max_tokens: maxTokens
  }
  // 模型级额外参数：可用来关掉默认深度思考（如 {"reasoning_effort":"none"}）或调 top_p。
  // 核心字段最后写回，避免配置误伤 model / messages / stream。
  const extraBody = parseObj(row.extra_body)
  const mergedPayload = {
    ...basePayload,
    ...extraBody,
    model: row.name,
    messages: basePayload.messages,
    stream: true
  }
  // OpenAI / 多数兼容服务只有显式要求才会在流式响应里给 usage（DeepSeek 会直接给）
  const payload = {
    ...mergedPayload,
    stream_options: { include_usage: true, ...(extraBody.stream_options ?? {}) }
  }

  // 生成速率用的计时：从请求发出算起，第一个内容片段到达时单独记一笔
  const startedAt = Date.now()
  let firstTokenAt = null

  const controller = new AbortController()
  // 注意：req 的 close 在请求体读取完成后就会触发，不能用来判断客户端断开
  res.on('close', () => {
    if (!res.writableEnded) controller.abort()
  })
  const requestInit = (value) => ({
    method: 'POST',
    headers,
    body: JSON.stringify(value),
    signal: controller.signal
  })
  const connectionError = (error) => {
    if (error.name === 'AbortError') return res.end()
    return res.status(502).json({ error: `连接模型服务失败：${error.message}` })
  }
  const upstreamError = async (response, cachedText = '') => {
    let text = cachedText
    if (!text) {
      try {
        text = await response.text()
      } catch {
        text = ''
      }
    }
    let message = text || response.statusText
    try {
      const parsed = JSON.parse(text)
      message = parsed?.error?.message || parsed?.message || message
    } catch {
      /* 非 JSON 错误体，直接使用原文 */
    }
    return res.status(response.status).json({ error: `模型服务返回 ${response.status}：${String(message).slice(0, 500)}` })
  }

  let upstream
  try {
    upstream = await fetch(url, requestInit(payload))
  } catch (error) {
    return connectionError(error)
  }

  if (!upstream.ok) {
    if (upstream.status === 400) {
      let text = ''
      try {
        text = await upstream.text()
      } catch {
        /* 忽略读取失败 */
      }
      // 少数本地服务 / 代理不认识 stream_options，去掉这个参数重试一次
      if (/stream_options|include_usage/i.test(text)) {
        try {
          upstream = await fetch(url, requestInit(mergedPayload))
        } catch (error) {
          return connectionError(error)
        }
        if (!upstream.ok) return upstreamError(upstream)
      } else {
        return upstreamError(upstream, text)
      }
    } else {
      return upstreamError(upstream)
    }
  }

  res.status(200)
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  if (typeof res.flushHeaders === 'function') res.flushHeaders()

  const send = (payload) => {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(payload)}\n\n`)
  }
  let finished = false
  let lastUsage = null
  let completionText = ''
  const markFirstToken = () => {
    if (firstTokenAt === null) firstTokenAt = Date.now()
  }

  // 流结束（或被中断）时统一算一次用量：优先用上游上报，没有就按字符估算
  const finishUsage = async () => {
    try {
      const base = lastUsage
        ? normalizeUsage(lastUsage, { messages, completionText })
        : estimateUsage(messages, completionText)
      const usage = attachTiming(attachContext(base, contextLength, maxTokens), {
        durationMs: Date.now() - startedAt,
        firstTokenMs: firstTokenAt === null ? null : firstTokenAt - startedAt
      })
      await logUsage({
        projectId,
        scene,
        modelName: row.name,
        providerName: row.provider_name ?? '',
        usage
      })
      send({ usage })
    } catch (error) {
      console.error('[usage] 记录本次调用用量失败：', error.message)
    }
  }

  const contentType = upstream.headers.get('content-type') || ''
  if (!contentType.includes('text/event-stream')) {
    try {
      const data = await upstream.json()
      const content = data?.choices?.[0]?.message?.content ?? ''
      if (typeof content === 'string' && content) {
        completionText += content
        send({ delta: content })
      }
      lastUsage = data?.usage ?? null
    } catch (error) {
      send({ error: `解析模型响应失败：${error.message}` })
    }
    await finishUsage()
    send({ done: true, ok: true })
    res.end()
    return
  }

  const reader = upstream.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''

  const handleEvent = (eventText) => {
    const dataLines = eventText
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
    if (!dataLines.length) return
    const raw = dataLines.join('\n')
    if (!raw || raw === '[DONE]') return
    let json
    try {
      json = JSON.parse(raw)
    } catch {
      return
    }
    if (json.error) {
      const message = json.error.message || JSON.stringify(json.error)
      send({ error: `模型服务报错：${String(message).slice(0, 300)}` })
      return
    }
    const choice = json.choices?.[0]
    const delta = choice?.delta?.content
    const reasoning = choice?.delta?.reasoning ?? choice?.delta?.reasoning_content
    if (typeof reasoning === 'string' && reasoning) {
      markFirstToken()
      completionText += reasoning
      send({ reasoning })
    }
    if (typeof delta === 'string' && delta) {
      markFirstToken()
      completionText += delta
      send({ delta })
    }
    if (!delta && typeof choice?.text === 'string' && choice.text) {
      markFirstToken()
      completionText += choice.text
      send({ delta: choice.text })
    }
    if (json.usage && typeof json.usage === 'object') lastUsage = json.usage
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const events = buffer.split(/\r?\n\r?\n/)
      buffer = events.pop() ?? ''
      for (const event of events) handleEvent(event)
    }
    buffer += decoder.decode()
    if (buffer.trim()) handleEvent(buffer)
    finished = true
  } catch (error) {
    if (!controller.signal.aborted) {
      send({ error: `读取模型流失败：${error.message}` })
    }
  } finally {
    await finishUsage()
    send({ done: true, ok: finished })
    if (!res.writableEnded && !res.destroyed) res.end()
  }
})

export default router
