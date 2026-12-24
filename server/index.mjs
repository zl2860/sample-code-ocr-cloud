#!/usr/bin/env node
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.mjs'
import { openDatabase, rowToSnapshot } from './db.mjs'
import { createStorage, detectMime, extForMime, mimeForExt } from './storage.mjs'
import { createSession, reviewerFromRequest, requireWeb, requireApp, inviteAccepted, cookieHeader, SESSION_COOKIE, sendJson } from './auth.mjs'
import { recognizeImage } from './ocr.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const publicDir = path.join(root, 'public')
const config = loadConfig()
const db = openDatabase(config)
const storage = createStorage(config)
const jobs = new Map()
const HASH = /^[a-f0-9]{64}$/
const ID = /^[A-Za-z0-9_-]{1,100}$/

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const codeKey = (value) => String(value ?? '').normalize('NFKC').trim().toLocaleUpperCase('en-US')
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const now = () => new Date().toISOString()
const fail = (message, status = 400) => Object.assign(new Error(message), { status })

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > max) {
        reject(fail('请求内容过大', 413))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJson(req, max = config.limits.snapshotBytes) {
  const body = await readBody(req, max)
  try { return JSON.parse(body.toString('utf8')) } catch { throw fail('请求格式无效') }
}

function decodeDataUrl(value) {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(value || ''))
  if (!match) throw fail('图片格式无效')
  const bytes = Buffer.from(match[2], 'base64')
  if (bytes.length > config.limits.photoDecodedBytes) throw fail('单张图片不能超过 2 MB', 413)
  return { mime: match[1], bytes }
}

function getSnapshot(id) {
  return rowToSnapshot(db.prepare('SELECT * FROM snapshots WHERE device_id = ?').get(id))
}

function getOverlayRows(deviceId) {
  return db.prepare('SELECT * FROM recognitions WHERE device_id = ?').all(deviceId)
}

function overlayFor(deviceId, sampleId) {
  const row = db.prepare('SELECT * FROM recognitions WHERE device_id = ? AND sample_id = ?').get(deviceId, sampleId)
  if (!row) return null
  return {
    recognition: row.recognition_json ? JSON.parse(row.recognition_json) : null,
    code: row.code,
    source: row.source,
    reviewedAt: row.reviewed_at,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  }
}

function saveOverlay(deviceId, sampleId, value, reviewer) {
  db.prepare(`
    INSERT INTO recognitions (device_id, sample_id, recognition_json, code, source, reviewed_at, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, sample_id) DO UPDATE SET
      recognition_json = excluded.recognition_json,
      code = excluded.code,
      source = excluded.source,
      reviewed_at = excluded.reviewed_at,
      updated_at = excluded.updated_at,
      updated_by = excluded.updated_by
  `).run(deviceId, sampleId, value.recognition ? JSON.stringify(value.recognition) : null, value.code ?? null, value.source ?? null, value.reviewedAt ?? null, now(), reviewer || 'system')
}

function effective(snapshot, sample) {
  const overlay = overlayFor(snapshot.id, sample.id)
  return {
    code: overlay ? overlay.code : sample.code,
    recognition: overlay?.recognition ?? sample.recognition ?? null,
    source: overlay?.source ?? sample.source ?? null,
    reviewedAt: overlay?.reviewedAt ?? null,
    overlay,
  }
}

function imageHashFor(snapshot, sample) {
  if (snapshot.snapshot?.photos?.[sample.id]) return snapshot.snapshot.photos[sample.id]
  if (sample.image?.id && HASH.test(sample.image.id)) return sample.image.id
  return null
}

function samplePhotoInfo(snapshot, sample) {
  const hash = imageHashFor(snapshot, sample)
  if (!hash) return null
  const ext = sample.image?.ext || 'jpg'
  return { hash, ext, url: `/api/web/images/${hash}.${ext}` }
}

function mergedState(snapshot) {
  const base = snapshot.snapshot.state
  const samples = base.samples.map(sample => {
    const current = effective(snapshot, sample)
    const recognition = current.recognition
    return {
      ...sample,
      code: current.code ?? null,
      source: current.source ?? sample.source ?? null,
      recognition,
      reviewedAt: current.reviewedAt ?? null,
      photo: samplePhotoInfo(snapshot, sample),
    }
  })
  return { ...base, samples }
}

function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw fail('记录格式无效')
  const state = snapshot.state
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw fail('记录格式无效')
  if (!['samples', 'boxes', 'projects', 'containers'].every(key => Array.isArray(state[key]))) throw fail('记录缺少必要字段')
  if (!Number.isSafeInteger(state.revision) || state.revision < 0) throw fail('记录版本无效')
  if (state.samples.length > 10000 || state.boxes.length > 1000) throw fail('记录数量超过上限')
  if (!snapshot.photos || typeof snapshot.photos !== 'object' || Array.isArray(snapshot.photos)) throw fail('图片清单无效')
  if (typeof snapshot.name !== 'string' || snapshot.name.length > 100) throw fail('设备名称无效')
  const sampleIds = new Set()
  for (const sample of state.samples) {
    if (!ID.test(sample.id)) throw fail('样本标识无效')
    if (sampleIds.has(sample.id)) throw fail('样本标识重复')
    sampleIds.add(sample.id)
    if (sample.image && !HASH.test(snapshot.photos[sample.id] || '')) throw fail('样本照片缺失')
  }
  for (const [sampleId, hash] of Object.entries(snapshot.photos)) {
    if (!sampleIds.has(sampleId)) throw fail('图片与样本不匹配')
    if (!HASH.test(hash)) throw fail('图片标识无效')
  }
  return state
}

function cleanCode(value) {
  if (value === null || value === undefined) return null
  const code = String(value).normalize('NFKC').trim()
  if (!code) return null
  if (code.length > 120 || /[\r\n\x00-\x1f]/.test(code)) throw fail('编号无效')
  return code
}

function duplicateCode(snapshot, sampleId, code) {
  if (!code) return null
  for (const sample of snapshot.snapshot.state.samples) {
    if (sample.id === sampleId) continue
    const current = effective(snapshot, sample)
    if (current.code && codeKey(current.code) === codeKey(code)) return sample.id
  }
  return null
}

function csvCell(value) {
  let text = String(value ?? '')
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return `"${text.replaceAll('"', '""')}"`
}

function makeCsv(rows, headers) {
  return '\ufeff' + [headers, ...rows.map(row => headers.map((_, i) => csvCell(row[i])))].map(row => row.join(',')).join('\r\n')
}

async function serveStatic(res, pathname) {
  const relative = pathname === '/' ? '/index.html' : pathname
  if (!/^\/(?:index\.html|app\.js|styles\.css|icon\.svg)$/.test(relative)) return false
  const file = path.join(publicDir, relative)
  try {
    const bytes = await fs.readFile(file)
    const type = relative.endsWith('.js') ? 'text/javascript; charset=utf-8' : relative.endsWith('.css') ? 'text/css; charset=utf-8' : relative.endsWith('.svg') ? 'image/svg+xml' : 'text/html; charset=utf-8'
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' })
    res.end(bytes)
    return true
  } catch {
    return false
  }
}

async function serveImage(res, hash, ext, cache = 'private, max-age=3600') {
  if (!HASH.test(hash)) return sendJson(res, 404, { error: '图片不存在' })
  const info = db.prepare('SELECT ext, mime FROM images WHERE hash = ?').get(hash)
  const realExt = ext || info?.ext
  if (!realExt) return sendJson(res, 404, { error: '图片不存在' })
  try {
    const bytes = await storage.get(hash, realExt)
    res.writeHead(200, { 'Content-Type': info?.mime || mimeForExt(realExt), 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' })
    res.end(bytes)
  } catch {
    sendJson(res, 404, { error: '图片不存在' })
  }
}

function recordImage(hash, ext, mime, size) {
  db.prepare('INSERT INTO images (hash, ext, mime, size, uploaded_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(hash) DO UPDATE SET ext = excluded.ext, mime = excluded.mime, size = excluded.size')
    .run(hash, ext, mime, size, now())
}

async function requireImageUploaded(hash) {
  const info = db.prepare('SELECT ext FROM images WHERE hash = ?').get(hash)
  if (!info) return false
  return Boolean(await storage.head(hash, info.ext))
}

function parsePhotoHash(urlPath) {
  const match = /^\/api\/photos\/([a-f0-9]{64})$/.exec(urlPath)
  return match ? match[1] : null
}

async function handleAppPhoto(req, res, hash) {
  if (!requireApp(req, res, config)) return
  const info = db.prepare('SELECT ext, mime FROM images WHERE hash = ?').get(hash)
  if (req.method === 'HEAD') {
    if (!info) { res.writeHead(404, { 'Cache-Control': 'no-store' }); return res.end() }
    const meta = await storage.head(hash, info.ext)
    if (!meta) { res.writeHead(404, { 'Cache-Control': 'no-store' }); return res.end() }
    res.writeHead(200, { 'Content-Length': meta.size, 'Content-Type': info.mime, 'Cache-Control': 'no-store' })
    return res.end()
  }
  if (req.method === 'GET') {
    if (!info) return sendJson(res, 404, { error: '图片不存在' })
    try {
      const bytes = await storage.get(hash, info.ext)
      res.writeHead(200, { 'Content-Type': info.mime, 'Cache-Control': 'private, max-age=3600' })
      return res.end(bytes)
    } catch {
      return sendJson(res, 404, { error: '图片不存在' })
    }
  }
  if (req.method !== 'PUT') return sendJson(res, 405, { error: '不支持的请求' })
  const contentType = String(req.headers['content-type'] || '')
  let mime; let bytes
  if (contentType.includes('application/json')) {
    const body = await readJson(req, Math.max(config.limits.photoBytes, 5 * 1024 * 1024))
    const decoded = decodeDataUrl(body.dataUrl)
    mime = decoded.mime; bytes = decoded.bytes
  } else {
    bytes = await readBody(req, config.limits.photoBytes)
    mime = detectMime(bytes)
    if (!mime) throw fail('图片格式无效')
    if (bytes.length > config.limits.photoDecodedBytes) throw fail('单张图片不能超过 2 MB', 413)
  }
  if (sha256(bytes) !== hash) throw fail('图片摘要与地址不一致')
  const ext = extForMime(mime)
  await storage.put(hash, ext, bytes, mime)
  recordImage(hash, ext, mime, bytes.length)
  sendJson(res, 200, { ok: true, hash, ext })
}

function webOverview() {
  const rows = db.prepare('SELECT * FROM snapshots').all().map(rowToSnapshot)
  return rows.map(snapshot => {
    const state = mergedState(snapshot)
    const boxes = state.boxes.map(box => {
      const samples = state.samples.filter(sample => sample.boxId === box.id)
      const recognition = sample => sample.recognition
      return {
        id: box.id,
        name: box.name,
        projectId: box.projectId,
        rows: box.rows,
        cols: box.cols,
        total: samples.length,
        pending: samples.filter(sample => !sample.code && !recognition(sample)).length,
        review: samples.filter(sample => recognition(sample) && ['review', 'unreadable'].includes(recognition(sample).status)).length,
        confirmed: samples.filter(sample => sample.code && (!recognition(sample) || ['assigned', 'confirmed'].includes(recognition(sample).status))).length,
        withImage: samples.filter(sample => sample.photo).length,
      }
    })
    return { id: snapshot.id, name: snapshot.name || snapshot.id, updatedAt: snapshot.updatedAt, revision: state.revision, projects: state.projects, boxes }
  })
}

function startOcrJob(deviceId, boxId, reviewer) {
  const snapshot = getSnapshot(deviceId)
  if (!snapshot) throw fail('找不到设备记录', 404)
  const state = mergedState(snapshot)
  const box = state.boxes.find(item => item.id === boxId)
  if (!box) throw fail('找不到盒子', 404)
  const allSamples = state.samples.filter(sample => sample.boxId === boxId)
  const pending = allSamples.filter(sample => sample.image && sample.source === 'photo' && !sample.code && !sample.recognition && sample.photo)
  const knownCodes = allSamples.map(sample => sample.code).filter(Boolean)
  const job = {
    id: randomBytes(12).toString('hex'),
    deviceId,
    boxId,
    boxName: box.name,
    reviewer,
    total: pending.length,
    done: 0,
    failed: 0,
    status: 'running',
    current: null,
    errors: [],
    createdAt: now(),
    finishedAt: null,
  }
  jobs.set(job.id, job)
  if (!pending.length) {
    job.status = 'done'
    job.finishedAt = now()
    return job
  }
  const run = async () => {
    let cursor = 0
    const worker = async () => {
      while (cursor < pending.length) {
        const sample = pending[cursor++]
        job.current = sample.id
        try {
          const bytes = await storage.get(sample.photo.hash, sample.photo.ext)
          const result = await recognizeImage({ config, bytes, filename: `${sample.id}.${sample.photo.ext}`, knownCodes })
          saveOverlay(deviceId, sample.id, {
            recognition: result.recognition,
            code: result.code,
            source: result.source,
            reviewedAt: null,
          }, 'ocr')
          if (result.code) knownCodes.push(result.code)
        } catch (error) {
          job.failed += 1
          job.errors.push({ sampleId: sample.id, message: error.message })
        }
        job.done += 1
        job.current = null
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(2, pending.length) }, worker))
      await mirrorRecognitions(deviceId)
      job.status = 'done'
    } catch (error) {
      job.status = 'failed'
      job.errors.push({ sampleId: null, message: error.message })
    } finally {
      job.finishedAt = now()
    }
  }
  void run()
  return job
}

function reviewSample(deviceId, sampleId, rawCode, reviewer) {
  const snapshot = getSnapshot(deviceId)
  if (!snapshot) throw fail('找不到设备记录', 404)
  const sample = snapshot.snapshot.state.samples.find(item => item.id === sampleId)
  if (!sample) throw fail('找不到样本记录', 404)
  const code = cleanCode(rawCode)
  if (code) {
    const conflict = duplicateCode(snapshot, sampleId, code)
    if (conflict) throw fail('同一设备已有相同编号', 409)
  }
  const current = effective(snapshot, sample)
  const recognition = current.recognition ? { ...current.recognition } : null
  const reviewedAt = now()
  if (recognition) {
    recognition.status = 'confirmed'
    recognition.reviewedAt = reviewedAt
  }
  const source = code === null
    ? 'blank'
    : current.code === null && recognition?.candidates?.[0]?.text?.toUpperCase() === code.toUpperCase()
      ? 'handwriting'
      : 'manual'
  const value = { recognition, code, source, reviewedAt, recognitionSource: source }
  saveOverlay(deviceId, sampleId, value, reviewer)
  return { sampleId, ...value }
}

function exportCsv(deviceId) {
  const snapshot = getSnapshot(deviceId)
  if (!snapshot) throw fail('找不到设备记录', 404)
  const state = mergedState(snapshot)
  const headers = ['样本ID', '项目', '盒名称', '格位', '识别编号', '录入方式', '识别状态', '候选值', '识别模型', '图片哈希', '人工处理时间']
  const rows = state.samples.map(sample => {
    const box = state.boxes.find(item => item.id === sample.boxId)
    const project = state.projects.find(item => item.id === box?.projectId)
    const recognition = sample.recognition
    return [
      sample.id,
      project?.name || '',
      box?.name || '',
      box ? `${Math.floor(sample.slot / Math.max(1, box.cols)) + 1}-${(sample.slot % Math.max(1, box.cols)) + 1}` : String(sample.slot),
      sample.code || '',
      sample.source || '',
      recognition?.status || '',
      (recognition?.candidates || []).map(item => `${item.text} ${Math.round(item.confidence * 100)}%`).join(' | '),
      recognition?.model || '',
      sample.photo?.hash || '',
      sample.reviewedAt || '',
    ]
  })
  return makeCsv(rows, headers)
}

async function mirrorSnapshot(deviceId, snapshot) {
  try {
    await storage.putJson(`snapshots/${deviceId}.json`, { deviceId, updatedAt: now(), snapshot })
  } catch (error) {
    console.error(`record mirror failed for snapshot ${deviceId}: ${error.message}`)
  }
}

async function mirrorRecognitions(deviceId) {
  try {
    await storage.putJson(`recognitions/${deviceId}.json`, { deviceId, updatedAt: now(), recognitions: appRecognitionRows(deviceId) })
  } catch (error) {
    console.error(`record mirror failed for recognitions ${deviceId}: ${error.message}`)
  }
}

function appRecognitionRows(deviceId) {
  const rows = deviceId
    ? db.prepare('SELECT * FROM recognitions WHERE device_id = ? ORDER BY updated_at').all(deviceId)
    : db.prepare('SELECT * FROM recognitions ORDER BY updated_at').all()
  return rows.map(row => ({
    deviceId: row.device_id,
    sampleId: row.sample_id,
    recognition: row.recognition_json ? JSON.parse(row.recognition_json) : null,
    code: row.code,
    source: row.source,
    reviewedAt: row.reviewed_at,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  }))
}

function webState(deviceId) {
  const snapshot = getSnapshot(deviceId)
  if (!snapshot) throw fail('找不到设备记录', 404)
  const state = mergedState(snapshot)
  return { device: snapshot.id, name: snapshot.name || '' , updatedAt: snapshot.updatedAt, ...state }
}

let snapshotQueue = Promise.resolve()
const serial = (fn) => {
  const result = snapshotQueue.then(fn, fn)
  snapshotQueue = result.catch(() => {})
  return result
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://cloud.local')
  const pathname = url.pathname
  const method = req.method || 'GET'
  try {
    if (await serveStatic(res, pathname)) return
    if (pathname === '/api/health' && method === 'GET') {
      return sendJson(res, 200, { ok: true, storage: storage.kind, cosConfigured: config.cosReady, visionConfigured: config.visionReady, inviteRequired: true })
    }
    if (pathname === '/api/auth/invite' && method === 'POST') {
      const body = await readJson(req, 10_000)
      const name = String(body.name || '').trim()
      if (!name || name.length > 60) return sendJson(res, 400, { error: '请填写称呼' })
      if (!inviteAccepted(db, config, body.code)) return sendJson(res, 401, { error: '邀请码不正确' })
      const session = createSession(db, name, config)
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': session.cookie, 'Cache-Control': 'no-store' })
      return res.end(JSON.stringify({ ok: true, reviewer: name }))
    }
    if (pathname === '/api/auth/session' && method === 'GET') {
      const reviewer = reviewerFromRequest(req, db)
      return reviewer ? sendJson(res, 200, { ok: true, reviewer }) : sendJson(res, 401, { error: '未登录' })
    }
    if (pathname === '/api/auth/logout' && method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': cookieHeader(SESSION_COOKIE, '', config, 0), 'Cache-Control': 'no-store' })
      return res.end(JSON.stringify({ ok: true }))
    }

    if (pathname === '/api/library' && method === 'GET') {
      if (!requireApp(req, res, config)) return
      const devices = db.prepare('SELECT * FROM snapshots').all().map(rowToSnapshot).map(snapshot => ({
        id: snapshot.id,
        ...snapshot.snapshot,
        digest: snapshot.digest,
        updatedAt: snapshot.updatedAt,
        recognitions: appRecognitionRows(snapshot.id),
      }))
      return sendJson(res, 200, { devices })
    }
    if (pathname === '/api/app/recognitions' && method === 'GET') {
      if (!requireApp(req, res, config)) return
      return sendJson(res, 200, { recognitions: appRecognitionRows(url.searchParams.get('device') || null) })
    }
    if (pathname === '/api/app/state' && method === 'GET') {
      if (!requireApp(req, res, config)) return
      return sendJson(res, 200, webState(url.searchParams.get('device') || ''))
    }
    if (pathname === '/api/app/photos/presign' && method === 'POST') {
      if (!requireApp(req, res, config)) return
      const body = await readJson(req, 10_000)
      const hash = String(body.hash || '')
      if (!HASH.test(hash)) return sendJson(res, 400, { error: '图片摘要无效' })
      const ext = String(body.ext || '').toLowerCase()
      if (!['jpg', 'jpeg', 'png', 'webp'].includes(ext)) return sendJson(res, 400, { error: '图片格式无效' })
      const mime = mimeForExt(ext)
      const signed = await storage.presignPut(hash, ext, mime)
      recordImage(hash, ext, mime, Number(body.size) || 0)
      return sendJson(res, 200, signed)
    }
    const photoHash = parsePhotoHash(pathname)
    if (photoHash) return handleAppPhoto(req, res, photoHash)

    const snapshotRoute = /^\/api\/devices\/([A-Za-z0-9_-]{1,100})\/snapshot$/.exec(pathname)
    if (snapshotRoute) {
      const deviceId = snapshotRoute[1]
      if (method === 'GET') {
        if (!requireApp(req, res, config)) return
        const current = getSnapshot(deviceId)
        return sendJson(res, 200, { digest: current?.digest || null, revision: current?.snapshot?.state?.revision ?? null })
      }
      if (method === 'PUT') {
        if (!requireApp(req, res, config)) return
        const body = await readJson(req, config.limits.snapshotBytes + 1024 * 1024)
        const snapshot = body?.snapshot
        const state = validateSnapshot(snapshot)
        const nextDigest = digest(snapshot)
        const result = await serial(async () => {
          const current = getSnapshot(deviceId)
          if (current?.digest === nextDigest) return { ok: true, digest: nextDigest }
          if ((current?.digest || null) !== (body?.expectedDigest ?? null)) throw fail('云端已有更新，请重试', 409)
          if (current && state.revision < current.snapshot.state.revision) throw fail('本机版本较旧，未覆盖云端记录', 409)
          for (const hash of new Set(Object.values(snapshot.photos))) {
            if (!(await requireImageUploaded(hash))) throw fail('照片尚未完整上传', 409)
          }
          db.prepare(`
            INSERT INTO snapshots (device_id, name, snapshot_json, digest, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(device_id) DO UPDATE SET name = excluded.name, snapshot_json = excluded.snapshot_json, digest = excluded.digest, updated_at = excluded.updated_at
          `).run(deviceId, snapshot.name, JSON.stringify(snapshot), nextDigest, now())
          await mirrorSnapshot(deviceId, snapshot)
          await mirrorRecognitions(deviceId)
          return { ok: true, digest: nextDigest }
        })
        return sendJson(res, 200, result)
      }
    }

    if (pathname === '/api/web/overview' && method === 'GET') {
      if (!requireWeb(req, res, db)) return
      return sendJson(res, 200, { devices: webOverview(), storage: storage.kind, visionConfigured: config.visionReady })
    }
    if (pathname === '/api/web/state' && method === 'GET') {
      if (!requireWeb(req, res, db)) return
      return sendJson(res, 200, webState(url.searchParams.get('device') || ''))
    }
    if (pathname === '/api/web/recognize' && method === 'POST') {
      const reviewer = requireWeb(req, res, db)
      if (!reviewer) return
      const body = await readJson(req, 10_000)
      if (!body.deviceId || !body.boxId) return sendJson(res, 400, { error: '缺少设备或盒子' })
      return sendJson(res, 200, { job: startOcrJob(String(body.deviceId), String(body.boxId), reviewer) })
    }
    const jobRoute = /^\/api\/web\/jobs\/([a-f0-9]{24})$/.exec(pathname)
    if (jobRoute && method === 'GET') {
      if (!requireWeb(req, res, db)) return
      const job = jobs.get(jobRoute[1])
      return job ? sendJson(res, 200, { job }) : sendJson(res, 404, { error: '找不到任务' })
    }
    if (pathname === '/api/web/review' && method === 'POST') {
      const reviewer = requireWeb(req, res, db)
      if (!reviewer) return
      const body = await readJson(req, 10_000)
      if (!body.deviceId || !body.sampleId) return sendJson(res, 400, { error: '缺少记录' })
      const reviewed = reviewSample(String(body.deviceId), String(body.sampleId), body.code, reviewer)
      await mirrorRecognitions(String(body.deviceId))
      return sendJson(res, 200, { ok: true, ...reviewed })
    }
    if (pathname === '/api/web/export' && method === 'GET') {
      if (!requireWeb(req, res, db)) return
      const deviceId = url.searchParams.get('device') || ''
      const csv = exportCsv(deviceId)
      const stamp = new Date().toISOString().slice(0, 10)
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="sample-code-ocr-${deviceId.slice(0, 24)}-${stamp}.csv"`,
        'Cache-Control': 'no-store',
      })
      return res.end(csv)
    }
    const imageRoute = /^\/api\/web\/images\/([a-f0-9]{64})\.(jpg|jpeg|png|webp)$/.exec(pathname)
    if (imageRoute && method === 'GET') {
      if (!requireWeb(req, res, db)) return
      return serveImage(res, imageRoute[1], imageRoute[2].toLowerCase())
    }

    sendJson(res, 404, { error: '找不到此功能' })
  } catch (error) {
    if (!res.headersSent) sendJson(res, error.status || 500, { error: error.message || '服务器错误' })
    else res.end()
  }
})

server.listen(config.port, config.host, () => {
  console.log(`sample-code-ocr-cloud listening on http://${config.host}:${config.port}`)
  console.log(`storage=${storage.kind} vision=${config.visionReady ? 'configured' : 'not configured'} inviteCodes=${config.inviteCodes.length}`)
})
