// 角色图片工具：把本地文件压成 data URI 后再存库。
// 之所以不在服务端落文件：本地 sql.js 与云端 D1 都只认文本列，data URI 两端天然兼容，
// 也省掉一套上传接口和静态目录。AI 生成的图片同样走 data URI，只是 source 记为 ai。

export interface CompressedImage {
  url: string
  width: number
  height: number
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('图片解析失败'))
    image.src = url
  })
}

/**
 * 把图片文件压成较短边的 data URI。
 * @param maxEdge 最长边像素；头像 384、立绘 900 足够界面展示，也避免撑爆 D1 单行。
 */
export async function compressImageFile(file: File, maxEdge = 900, quality = 0.78): Promise<CompressedImage> {
  if (!file.type.startsWith('image/')) throw new Error('请选择图片文件')
  const original = await readAsDataUrl(file)
  const image = await loadImage(original)
  const width = image.naturalWidth || image.width
  const height = image.naturalHeight || image.height
  if (!width || !height) throw new Error('图片尺寸无效')

  const scale = Math.min(1, maxEdge / Math.max(width, height))
  // 小图且原 data URI 不长时直接沿用，避免二次编码损失
  if (scale === 1 && original.length <= 360_000) {
    return { url: original, width, height }
  }

  const canvas = document.createElement('canvas')
  const targetWidth = Math.max(1, Math.round(width * scale))
  const targetHeight = Math.max(1, Math.round(height * scale))
  canvas.width = targetWidth
  canvas.height = targetHeight
  const context = canvas.getContext('2d')
  if (!context) return { url: original, width, height }
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, targetWidth, targetHeight)
  context.drawImage(image, 0, 0, targetWidth, targetHeight)
  const url = canvas.toDataURL('image/jpeg', quality)
  return { url, width: targetWidth, height: targetHeight }
}

export function isUsableImageUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const url = value.trim()
  return /^(https?:\/\/|data:image\/)/i.test(url)
}
