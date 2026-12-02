// 环境变量加载：不引入 dotenv 依赖，Node 18 / 20 / 22 都能跑。
// 只在第一次读取配置时执行一次；已存在的环境变量优先，不会被文件覆盖。
//
// 注意：路由文件同时被 worker/（Cloudflare Workers）复用，那里没有 node:fs，
// 所以 fs / path 用动态 import 并容错——导入失败就当作「没有 .env，只读真实环境变量」。
import { fileURLToPath } from 'node:url'

let loaded = false
let nodeFs = null
let nodePath = null

try {
  const [fsModule, pathModule] = await Promise.all([import('node:fs'), import('node:path')])
  nodeFs = fsModule.default ?? fsModule
  nodePath = pathModule.default ?? pathModule
} catch {
  nodeFs = null
  nodePath = null
}

function parseEnvText(text) {
  const result = {}
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const index = trimmed.indexOf('=')
    if (index <= 0) continue
    const key = trimmed.slice(0, index).trim()
    let value = trimmed.slice(index + 1).trim()
    if (value.length >= 2) {
      const first = value[0]
      const last = value[value.length - 1]
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) value = value.slice(1, -1)
    }
    if (key) result[key] = value
  }
  return result
}

// 依次尝试 server/.env 与项目根 .env；找不到就静默跳过（本地未配置时行为不变）
export function loadEnvFile() {
  if (loaded) return
  loaded = true
  if (!nodeFs || !nodePath) return

  let here
  try {
    here = nodePath.dirname(fileURLToPath(import.meta.url))
  } catch {
    return
  }

  const candidates = [nodePath.resolve(here, '../.env'), nodePath.resolve(here, '../../.env')]
  for (const file of candidates) {
    try {
      if (!nodeFs.existsSync(file)) continue
      if (typeof process.loadEnvFile === 'function') {
        process.loadEnvFile(file)
        continue
      }
      const parsed = parseEnvText(nodeFs.readFileSync(file, 'utf8'))
      for (const [key, value] of Object.entries(parsed)) {
        if (process.env[key] === undefined) process.env[key] = value
      }
    } catch (error) {
      console.warn(`[config] 读取 ${file} 失败：${error.message}`)
    }
  }
}
