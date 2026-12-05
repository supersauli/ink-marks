// DSH（DeepSeek Harness）dsh-api-expand 插件客户端。
//
// 与原先的 OpenAI 兼容 /chat/completions 相比有三处差异：
// 1. 地址固定为 /api-expand/run，非流式，一次返回本轮对话的完整结果；
// 2. 请求体只有 { prompt, model? }，多轮 message 需要先拼成一段 prompt；
// 3. 鉴权用 Authorization: Bearer <Token>，Token 来自服务端配置，不下发给前端。
import { int } from './util.js'
import { loadEnvFile } from './config.js'

// 路由同时被 Cloudflare Workers 复用：拿不到 node:fs / node:os 时就跳过工作区兜底
let nodeFs = null
let nodeOs = null
let nodePath = null
try {
  const [fsModule, osModule, pathModule] = await Promise.all([
    import('node:fs'),
    import('node:os'),
    import('node:path')
  ])
  nodeFs = fsModule.default ?? fsModule
  nodeOs = osModule.default ?? osModule
  nodePath = pathModule.default ?? pathModule
} catch {
  nodeFs = null
  nodeOs = null
  nodePath = null
}

// DSH 要求 workspace 是「已存在的、平台原生绝对路径」。
// - Git Bash 里 TMPDIR 常被设成 /tmp，字符串拼接会发出 '/tmp//dsh-api-expand-workspace'；
//   Windows 版 DSH 会报 "Workspace path is not fully qualified"。
// - 反过来，Cloudflare Workers 跑在 Linux，但 DSH 宿主可能是 Windows（ngrok 暴露）。
//   这时 path.resolve('C:\\tmp\\...') 在 POSIX 上会得到 '/cwd/C:\\tmp\\...'，反而把合法路径改坏。
// 所以 Windows 绝对路径原样保留（只统一斜杠），其余交给 path.resolve。
const WINDOWS_ABS_PATH = /^[A-Za-z]:[\\/]|^\\\\/
function normalizeWorkspace(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  if (WINDOWS_ABS_PATH.test(value)) return value.replace(/\//g, '\\')
  if (!nodePath) return value
  try {
    return nodePath.resolve(value)
  } catch {
    return value
  }
}

// 只有本机就是 Windows DSH 宿主时才用本地临时目录兜底。
// Worker/Linux 侧无法为 Windows DSH 生成合法路径，宁可不传，让 DSH 明确提示配 DSH_WORKSPACE。
function defaultWorkspace() {
  if (process.platform !== 'win32' || !nodeFs || !nodeOs || !nodePath) return ''
  try {
    const dir = nodePath.resolve(nodeOs.tmpdir(), 'dsh-api-expand-workspace')
    nodeFs.mkdirSync(dir, { recursive: true })
    return dir
  } catch {
    return ''
  }
}

const DEFAULT_BASE_URL = 'http://127.0.0.1:3080'
const DEFAULT_TIMEOUT_MS = 180000
const ROLE_LABELS = { system: '系统设定', user: '用户', assistant: '助手' }

// 带 HTTP 状态码的领域错误，路由层据此决定回给前端的状态码
export class DshError extends Error {
  constructor(message, { status = 502, code = 'dsh_error', detail = '' } = {}) {
    super(message)
    this.name = 'DshError'
    this.status = status
    this.code = code
    this.detail = detail
  }
}

function readEnv(...names) {
  for (const name of names) {
    const value = process.env[name]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

// 允许配置成 http://ip:3080 / http://ip:3080/api-expand / http://ip:3080/api-expand/run 三种写法
export function resolveExpandUrl(raw) {
  const value = String(raw ?? '')
    .trim()
    .replace(/\/+$/, '')
  if (!value) return `${DEFAULT_BASE_URL}/api-expand/run`
  const withProtocol = /^https?:\/\//i.test(value) ? value : `http://${value}`
  if (/\/api-expand\/run$/i.test(withProtocol)) return withProtocol
  if (/\/api-expand$/i.test(withProtocol)) return `${withProtocol}/run`
  return `${withProtocol}/api-expand/run`
}

// 配置优先级：单个服务商（api_type = dsh）填的值 > 环境变量 > 默认值
export function dshConfig(override = {}) {
  loadEnvFile()

  const rawBase = String(override.baseUrl ?? '').trim() || readEnv('DSH_API_URL', 'DSH_BASE_URL')
  const token = String(override.token ?? '').trim() || readEnv('DSH_API_TOKEN', 'DSH_TOKEN')
  const model = String(override.model ?? '').trim() || readEnv('DSH_MODEL')
  const workspace = String(override.workspace ?? '').trim() || readEnv('DSH_WORKSPACE')
  // Agent 运行模式（standard / ptc / minimal / cordis / liangshen / redteam / unrestricted…）。
  // 留空表示不传，交给 DSH 用它当前的默认 preset。
  const preset = String(override.preset ?? '').trim() || readEnv('DSH_PRESET')
  const timeout = int(readEnv('DSH_TIMEOUT_MS'), DEFAULT_TIMEOUT_MS)

  return {
    enabled: Boolean(rawBase),
    url: resolveExpandUrl(rawBase),
    token,
    model,
    workspace,
    preset,
    timeoutMs: timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS
  }
}

// 模型名留空或写成 auto / default 时表示「不指定模型」，交给 DSH 用它自己的默认模型
export function normalizeDshModel(name) {
  const value = String(name ?? '').trim()
  if (!value) return ''
  return ['auto', 'default', 'dsh', 'dsh-api-expand'].includes(value.toLowerCase()) ? '' : value
}

// 把 OpenAI 风格的 messages 规范化：过滤空内容、非法角色一律按 user 处理
export function normalizeMessages(messages = []) {
  return (Array.isArray(messages) ? messages : [])
    .map((message) => ({
      role: ['system', 'assistant', 'user'].includes(message?.role) ? message.role : 'user',
      content: String(message?.content ?? '').trim()
    }))
    .filter((message) => message.content)
}

// dsh-api-expand 只收一个 prompt：单条用户消息直接透传，多轮按角色分段拼接
export function buildPrompt(messages = []) {
  const list = normalizeMessages(messages)
  if (!list.length) throw new DshError('对话内容为空，无法生成 prompt', { status: 400, code: 'empty_prompt' })
  const hasSystem = list.some((message) => message.role === 'system')
  if (!hasSystem && list.length === 1 && list[0].role === 'user') return list[0].content
  return list
    .map((message) => `【${ROLE_LABELS[message.role] ?? '用户'}】\n${message.content}`)
    .join('\n\n')
}

// 从返回 JSON 里找最终回复文本。插件版本不同字段名会有差异，这里按常见字段递归查找。
function findReply(node, depth = 0) {
  if (node === null || node === undefined || depth > 6) return ''
  if (typeof node === 'string') return node.trim()
  if (typeof node === 'number' || typeof node === 'boolean') return ''
  if (Array.isArray(node)) {
    return node
      .map((item) => findReply(item, depth + 1))
      .filter(Boolean)
      .join('')
  }
  if (typeof node !== 'object') return ''

  // OpenAI 风格：choices[0].message.content
  if (Array.isArray(node.choices) && node.choices.length) {
    const choice = node.choices[0]
    const hit = findReply(choice?.message ?? choice?.delta ?? choice?.text, depth + 1)
    if (hit) return hit
  }

  const keys = [
    'reply',
    'text',
    'output',
    'output_text',
    'content',
    'answer',
    'result',
    'completion',
    'generated_text',
    'message',
    'data',
    'response'
  ]
  for (const key of keys) {
    if (!(key in node)) continue
    const hit = findReply(node[key], depth + 1)
    if (hit) return hit
  }
  return ''
}

export function extractReplyText(payload) {
  return findReply(payload)
}

// 从插件返回体里挑出最有信息量的错误文案：data.error.message > error > msg
function errorMessageOf(data) {
  const nested = data?.data?.error
  const nestedMessage =
    typeof nested === 'string' ? nested : typeof nested?.message === 'string' ? nested.message : ''
  if (nestedMessage.trim()) return nestedMessage.trim()
  if (typeof data?.error === 'string' && data.error.trim()) return data.error.trim()
  if (typeof data?.error?.message === 'string' && data.error.message.trim()) return data.error.message.trim()
  const msg = typeof data?.msg === 'string' ? data.msg.trim() : ''
  return msg && msg !== 'error' ? msg : ''
}

function parseErrorDetail(bodyText) {
  const raw = String(bodyText ?? '').trim()
  if (!raw) return '响应为空'
  try {
    const data = JSON.parse(raw)
    const message = errorMessageOf(data)
    if (message) return message.slice(0, 300)
  } catch {
    /* 非 JSON 错误体，直接截取原文 */
  }
  return raw.slice(0, 300)
}

function upstreamError(status, bodyText) {
  const detail = parseErrorDetail(bodyText)
  if (status === 401 || status === 403) {
    // 插件用 code 区分：-2 = 宿主里还没配 token，-1 = 请求头缺失 / 口令不匹配
    let code = null
    try {
      code = JSON.parse(bodyText)?.code ?? null
    } catch {
      /* 非 JSON 错误体 */
    }
    if (code === -2) {
      return new DshError('DSH 还没有配置接口 token：先去 DSH 的「设置 → API 扩展」填一个口令，再把同一个值填到这里', {
        status: 500,
        code: 'dsh_missing_token',
        detail
      })
    }
    return new DshError(`DSH 鉴权失败（${status}）：Token 无效或已过期，请检查配置的 Token`, {
      status: 502,
      code: 'dsh_unauthorized',
      detail
    })
  }
  if (status === 404) {
    return new DshError('DSH 接口不存在（404），请确认地址以 /api-expand 结尾、且已安装 dsh-api-expand 插件', {
      status: 502,
      code: 'dsh_not_found',
      detail
    })
  }
  if (status === 405) {
    return new DshError('DSH 接口方法不对（405）：/api-expand/run 只接受 POST；也说明 dsh-api-expand 插件可能没装在这个 profile 上', {
      status: 502,
      code: 'dsh_method',
      detail
    })
  }
  if (status === 429) {
    return new DshError('DSH 服务限流（429），请稍后重试', { status: 503, code: 'dsh_rate_limited', detail })
  }
  if (status === 504) {
    return new DshError('DSH 这一轮执行超时（504），可以调大超时或精简 prompt', { status: 504, code: 'dsh_timeout', detail })
  }
  if (status >= 500) {
    return new DshError(`DSH 服务内部错误（${status}）：${detail}`, { status: 502, code: 'dsh_upstream_error', detail })
  }
  return new DshError(`DSH 接口返回 ${status}：${detail}`, { status: 400, code: 'dsh_bad_request', detail })
}

/**
 * 调用 dsh-api-expand，一次拿到本轮完整回复。
 * @returns {Promise<{text: string, usage: object|null, durationMs: number, raw: any}>}
 */
export async function callDshExpand({ prompt, model = '', workspace = '', preset = '', config = dshConfig(), signal } = {}) {
  const text = String(prompt ?? '').trim()
  if (!text) throw new DshError('对话内容为空，无法请求 DSH', { status: 400, code: 'empty_prompt' })
  if (!config.token) throw new DshError('DSH 未配置访问令牌，请设置 DSH_API_TOKEN', { status: 500, code: 'dsh_missing_token' })

  const payload = { prompt: text }
  if (model) payload.model = model
  // Agent 运行模式：显式 > 配置，留空则不写这个字段，用 DSH 当前默认 preset
  const mode = String(preset || config.preset || '').trim()
  if (mode) payload.preset = mode
  // 插件在没有默认工作区时强制要求 workspace，这里按「显式传入 > 配置 > 专用临时目录」兜底
  const dir = normalizeWorkspace(workspace || config.workspace || '') || defaultWorkspace()
  if (dir) payload.workspace = dir

  // 插件自身也有一层超时（默认 20 分钟，最大 1 小时）。不透传的话，即使本端调到 30 分钟，
  // DSH 侧仍会先按默认值取消本轮。这里留 60 秒余量，让本端计时器先到、能给出明确提示。
  if (config.timeoutMs > 0) {
    payload.timeoutMs = Math.min(config.timeoutMs + 60000, 3600000)
  }

  // 超时与调用方取消合并：任一触发都中断上游请求，但两者要区分开，便于给出不同提示
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, config.timeoutMs)
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }

  const startedAt = Date.now()
  let response
  let bodyText = ''
  let attempt = 0
  try {
    for (;;) {
      try {
        response = await fetch(config.url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
            // 经 ngrok 暴露时，免费版会对浏览器 UA 返回警告页；这个头让 ngrok 直接放行
            'ngrok-skip-browser-warning': 'true'
          },
          body: JSON.stringify(payload),
          signal: controller.signal
        })
        // 注意：把响应体读取也放进 try，超时计时器才能覆盖整个往返过程
        bodyText = await response.text()
        break
      } catch (error) {
        if (timedOut || signal?.aborted) throw error
        // DSH 重启或空闲连接被对端关闭时，复用的 keep-alive 连接会直接 fetch failed；
        // 换一条新连接重试一次即可，第二次仍失败才按不可达处理。
        if (attempt === 0) {
          attempt += 1
          continue
        }
        throw error
      }
    }
  } catch (error) {
    if (timedOut) {
      const seconds = config.timeoutMs % 1000 === 0 ? String(config.timeoutMs / 1000) : (config.timeoutMs / 1000).toFixed(1)
      throw new DshError(`DSH 接口响应超时（${seconds} 秒）`, {
        status: 504,
        code: 'dsh_timeout'
      })
    }
    if (signal?.aborted) throw new DshError('请求已取消', { status: 499, code: 'dsh_aborted' })
    throw new DshError(`无法连接 DSH 服务（${config.url}）：${error.message}`, {
      status: 502,
      code: 'dsh_unreachable'
    })
  } finally {
    clearTimeout(timer)
    if (signal?.removeEventListener) signal.removeEventListener('abort', onAbort)
  }

  const durationMs = Date.now() - startedAt
  if (!response.ok) throw upstreamError(response.status, bodyText)

  let data
  try {
    data = JSON.parse(bodyText)
  } catch {
    throw new DshError(`DSH 返回内容不是合法 JSON：${bodyText.slice(0, 300)}`, {
      status: 502,
      code: 'dsh_invalid_json'
    })
  }

  // 插件统一用 { code, msg, data } 返回：code 0 成功，-1 参数/执行错误，-2 未配 token
  if (typeof data?.code === 'number' && data.code !== 0) {
    const message = (errorMessageOf(data) || '未知错误').slice(0, 300)
    throw new DshError(`DSH 执行失败（code ${data.code}）：${message}`, {
      status: data.code === -2 ? 500 : 502,
      code: data.code === -2 ? 'dsh_missing_token' : 'dsh_run_failed',
      detail: message
    })
  }

  // 插件把正文放在 data.reply；若这一轮出错但带了部分输出，也优先返回已有内容
  const reply = extractReplyText(data?.data?.reply ? { reply: data.data.reply } : data)
  if (!reply) {
    const failure = errorMessageOf(data)
    throw new DshError(
      failure
        ? `DSH 这一轮没有产出回复：${String(failure).slice(0, 300)}`
        : `未能从 DSH 返回结果中解析出回复文本：${JSON.stringify(data).slice(0, 300)}`,
      { status: 502, code: 'dsh_empty_reply' }
    )
  }

  return {
    text: reply,
    // 插件若带用量就原样交给上层归一化，没有则由上层按字符估算
    usage: data?.usage ?? data?.data?.usage ?? null,
    durationMs,
    raw: data
  }
}

// 由 run 地址换算出 inspect 地址：/api-expand/run → /api-expand/inspect
export function resolveInspectUrl(runUrl) {
  const value = String(runUrl ?? '')
    .trim()
    .replace(/\/+$/, '')
  if (/\/run$/i.test(value)) return value.replace(/\/run$/i, '/inspect')
  const index = value.lastIndexOf('/')
  return index > 0 ? `${value.slice(0, index)}/inspect` : `${value}/inspect`
}

/**
 * 读取部署信息：端口、默认模型、可用模型列表（id 是 "provider/model"）。
 * 它不会发起对话，适合用来验证插件是否加载、Token 是否正确。
 */
export async function inspectDsh({ config = dshConfig() } = {}) {
  if (!config.token) throw new DshError('DSH 未配置访问令牌，请先填 Token', { status: 500, code: 'dsh_missing_token' })

  const url = resolveInspectUrl(config.url)
  const timeoutMs = Math.min(config.timeoutMs, 30000)
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  let response
  let bodyText = ''
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: 'application/json',
        'ngrok-skip-browser-warning': 'true'
      },
      signal: controller.signal
    })
    bodyText = await response.text()
  } catch (error) {
    if (timedOut) {
      throw new DshError(`读取 DSH 部署信息超时（${Math.round(timeoutMs / 1000)} 秒）`, {
        status: 504,
        code: 'dsh_timeout'
      })
    }
    throw new DshError(`无法连接 DSH 服务（${url}）：${error.message}`, { status: 502, code: 'dsh_unreachable' })
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) throw upstreamError(response.status, bodyText)

  let data
  try {
    data = JSON.parse(bodyText)
  } catch {
    throw new DshError(`DSH 返回内容不是合法 JSON：${bodyText.slice(0, 300)}`, {
      status: 502,
      code: 'dsh_invalid_json'
    })
  }
  if (typeof data?.code === 'number' && data.code !== 0) {
    throw new DshError(`DSH 部署信息读取失败（code ${data.code}）：${String(data?.msg ?? '').slice(0, 200)}`, {
      status: data.code === -2 ? 500 : 502,
      code: data.code === -2 ? 'dsh_missing_token' : 'dsh_inspect_failed'
    })
  }
  return data?.data ?? {}
}

// 可用模型列表，元素是插件要求的 "provider/model" 字符串
export async function listDshModels(config = dshConfig()) {
  const info = await inspectDsh({ config })
  const models = Array.isArray(info?.models) ? info.models : []
  return models
    .map((item) => (typeof item === 'string' ? item : item?.id))
    .filter(Boolean)
    .map((id) => String(id))
}

// 读取 DSH 当前注册的 Agent 预设（standard / ptc / minimal / unrestricted …）。
// 供设置界面动态填充「运行模式」下拉，避免把模式名写死在前端。
export async function listDshPresets(config = dshConfig()) {
  const info = await inspectDsh({ config })
  const presets = Array.isArray(info?.presets) ? info.presets : []
  return presets
    .map((item) => (typeof item === 'string' ? item : item?.id))
    .filter(Boolean)
    .map((id) => String(id))
}
