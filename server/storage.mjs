import fs from 'node:fs/promises'
import path from 'node:path'
import COS from 'cos-nodejs-sdk-v5'

const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }
export const EXT_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }

export function mimeForExt(ext) {
  return EXT_MIME[String(ext || '').toLowerCase()] || 'application/octet-stream'
}

export function extForMime(mime) {
  return MIME_EXT[String(mime || '').toLowerCase()] || 'jpg'
}

export function detectMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (bytes.length >= 6 && bytes.toString('ascii', 0, 3) === 'GIF') return 'image/gif'
  return ''
}

export function createStorage(config) {
  if (config.cosReady) {
    const cos = new COS({ SecretId: config.cos.secretId, SecretKey: config.cos.secretKey })
    const keyOf = (hash, ext) => `${config.cos.prefix}${hash}.${String(ext).toLowerCase()}`
    const call = (method, params) => new Promise((resolve, reject) => cos[method](params, (err, data) => err ? reject(err) : resolve(data)))
    return {
      kind: 'cos',
      keyOf,
      async put(hash, ext, bytes, mime) {
        await call('putObject', { Bucket: config.cos.bucket, Region: config.cos.region, Key: keyOf(hash, ext), Body: bytes, ContentType: mime })
      },
      async get(hash, ext) {
        const data = await call('getObject', { Bucket: config.cos.bucket, Region: config.cos.region, Key: keyOf(hash, ext) })
        return Buffer.from(data.Body)
      },
      async head(hash, ext) {
        try {
          const data = await call('headObject', { Bucket: config.cos.bucket, Region: config.cos.region, Key: keyOf(hash, ext) })
          return { size: Number(data.headers?.['content-length'] || 0), mime: data.headers?.['content-type'] || '' }
        } catch (error) {
          if (error.statusCode === 404) return null
          throw error
        }
      },
      async presignPut(hash, ext, mime, expires = 900) {
        const url = await new Promise((resolve, reject) => {
          cos.getObjectUrl({
            Bucket: config.cos.bucket,
            Region: config.cos.region,
            Key: keyOf(hash, ext),
            Method: 'PUT',
            Sign: true,
            Expires: expires,
            Headers: { 'Content-Type': mime },
          }, (err, data) => err ? reject(err) : resolve(data.Url))
        })
        return { provider: 'cos', url, method: 'PUT', headers: { 'Content-Type': mime }, expiresAt: new Date(Date.now() + expires * 1000).toISOString() }
      },
      async putJson(name, value) {
        await call('putObject', {
          Bucket: config.cos.bucket,
          Region: config.cos.region,
          Key: `${config.cos.recordPrefix}${String(name).replace(/^\/+/, '')}`,
          Body: JSON.stringify(value, null, 2),
          ContentType: 'application/json; charset=utf-8',
        })
      },
      async getJson(name) {
        const data = await call('getObject', {
          Bucket: config.cos.bucket,
          Region: config.cos.region,
          Key: `${config.cos.recordPrefix}${String(name).replace(/^\/+/, '')}`,
        })
        return JSON.parse(Buffer.from(data.Body).toString('utf8'))
      },
    }
  }

  const root = path.join(config.dataDir, 'images')
  const records = path.join(config.dataDir, 'records')
  const fileOf = (hash, ext) => path.join(root, `${hash}.${String(ext).toLowerCase()}`)
  const recordPath = (name) => {
    const safe = String(name).split('/').filter((part) => part && part !== '.' && part !== '..').join('/')
    const file = path.join(records, safe)
    if (!file.startsWith(records + path.sep)) throw new Error('记录路径无效')
    return file
  }
  return {
    kind: 'local',
    keyOf: (hash, ext) => `${hash}.${String(ext).toLowerCase()}`,
    async put(hash, ext, bytes) {
      await fs.mkdir(root, { recursive: true })
      const file = fileOf(hash, ext)
      const temp = `${file}.${process.pid}.${Date.now()}.tmp`
      await fs.writeFile(temp, bytes)
      await fs.rename(temp, file)
    },
    async get(hash, ext) {
      return fs.readFile(fileOf(hash, ext))
    },
    async head(hash, ext) {
      try {
        const info = await fs.stat(fileOf(hash, ext))
        return { size: info.size, mime: mimeForExt(ext) }
      } catch {
        return null
      }
    },
    async presignPut(hash, ext, mime, expires = 900) {
      const base = config.publicOrigin || `http://${config.host}:${config.port}`
      return {
        provider: 'local',
        url: `${base}/api/photos/${hash}`,
        method: 'PUT',
        headers: { 'Content-Type': mime },
        expiresAt: new Date(Date.now() + expires * 1000).toISOString(),
      }
    },
    async putJson(name, value) {
      const file = recordPath(name)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, JSON.stringify(value, null, 2))
    },
    async getJson(name) {
      return JSON.parse(await fs.readFile(recordPath(name), 'utf8'))
    },
  }
}
