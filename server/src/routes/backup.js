import { Router } from 'express'
import { exportBackup, importBackup } from '../backup.js'
import { str } from '../util.js'

const router = Router()

router.get('/backup/export', async (req, res) => {
  const scope = str(req.query.scope, 'all')
  const projectId = str(req.query.projectId)
  const includeSecrets = req.query.includeSecrets === '1' || req.query.includeSecrets === 'true'
  try {
    res.json(await exportBackup({ scope, projectId, includeSecrets }))
  } catch (error) {
    res.status(400).json({ error: error.message || '导出备份失败' })
  }
})

router.post('/backup/import', async (req, res) => {
  const body = req.body ?? {}
  const mode = str(body.mode, 'merge')
  try {
    res.json(await importBackup(body.payload, mode))
  } catch (error) {
    res.status(400).json({ error: error.message || '导入备份失败' })
  }
})

export default router
