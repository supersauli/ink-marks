import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// 本地运行时：注入 node:sqlite 驱动并完成建表/seed（须在任何路由 import 之前）
import './db-local.js'

import backupRouter from './routes/backup.js'
import projectsRouter from './routes/projects.js'
import outlinesRouter from './routes/outlines.js'
import chaptersRouter from './routes/chapters.js'
import charactersRouter from './routes/characters.js'
import cardsRouter from './routes/cards.js'
import itemsRouter from './routes/items.js'
import notesRouter from './routes/notes.js'
import overviewRouter from './routes/overview.js'
import revisionsRouter from './routes/revisions.js'
import versionsRouter from './routes/versions.js'
import providersRouter from './routes/providers.js'
import chatRouter from './routes/chat.js'
import usageRouter from './routes/usage.js'
import { checkAuth, authEnabled } from './security.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const app = express()

app.use(express.json({ limit: '64mb' }))

app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() })
})

// 访问认证：仅当设置 NOVEL_ACCESS_TOKEN 时启用；本地未设置则完全放行。
// health 已在上方面放行，这里保护其余全部 /api 接口。
app.use('/api', (req, res, next) => {
  if (!authEnabled() || checkAuth(req)) return next()
  return res.status(401).json({ error: '需要访问令牌' })
})

app.use('/api', backupRouter)
app.use('/api/projects', projectsRouter)
app.use('/api/outlines', outlinesRouter)
app.use('/api', chaptersRouter)
app.use('/api', charactersRouter)
app.use('/api', cardsRouter)
app.use('/api', itemsRouter)
app.use('/api', notesRouter)
app.use('/api', overviewRouter)
app.use('/api', revisionsRouter)
app.use('/api', versionsRouter)
app.use('/api', providersRouter)
app.use('/api', chatRouter)
app.use('/api', usageRouter)

app.use('/api', (req, res) => {
  res.status(404).json({ error: '接口不存在' })
})

// 优先匹配本地开发路径 (server/src -> web/dist)，其次匹配部署打包路径 (dist/src -> dist/web/dist)
let webDist = path.resolve(here, '../../web/dist')
if (!fs.existsSync(webDist)) {
  webDist = path.resolve(here, '../web/dist')
}
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist))
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next()
    res.sendFile(path.join(webDist, 'index.html'))
  })
}

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error)
  const status = error?.status && Number.isInteger(error.status) ? error.status : 500
  console.error('[api error]', error)
  res.status(status).json({ error: error?.message || '服务器内部错误' })
})

const port = Number(process.env.PORT) || 8787
const server = app.listen(port, '0.0.0.0', () => {
  console.log(`[novel-studio] api listening on http://127.0.0.1:${port}`)
  if (fs.existsSync(webDist)) console.log(`[novel-studio] serving web build from ${webDist}`)
})
// 长任务（DSH agent 可能跑几十分钟）不能被 Node 默认的 5 分钟请求超时切断
server.requestTimeout = 0
server.headersTimeout = 0
server.timeout = 0
