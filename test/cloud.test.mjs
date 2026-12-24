import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import jpeg from '../lib/vendor/jpeg-js/index.js'
import { normalizeHandwriting } from '../lib/handwriting.mjs'
import { createStorage } from '../server/storage.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

async function waitFor(url) {
  for (let i = 0; i < 80; i++) {
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`server did not start: ${url}`)
}

function makeJpeg() {
  const width = 200
  const height = 300
  const data = new Uint8Array(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 240
    data[i + 1] = 235
    data[i + 2] = 225
    data[i + 3] = 255
  }
  return Buffer.from(jpeg.encode({ data, width, height }, 85).data)
}

test('APP recognition schema keeps two candidates and threshold status', () => {
  const recognition = normalizeHandwriting({ candidates: [{ text: 'LQ123456', confidence: 0.97 }, { text: 'LQ123458', confidence: 0.02 }] })
  assert.equal(recognition.status, 'assigned')
  assert.equal(recognition.candidates.length, 2)
  const review = normalizeHandwriting({ candidates: [{ text: 'LQ123456', confidence: 0.6 }, { text: 'LQ123458', confidence: 0.3 }] })
  assert.equal(review.status, 'review')
})

test('COS presigned upload URL is signed for PUT and contains no secret key', async () => {
  const storage = createStorage({
    cosReady: true,
    dataDir: '/tmp/unused',
    publicOrigin: '',
    host: '127.0.0.1',
    port: 8790,
    cos: { secretId: 'test-secret-id', secretKey: 'test-secret-key', bucket: 'test-bucket-123', region: 'ap-guangzhou', prefix: 'images/', recordPrefix: 'records/' },
  })
  const signed = await storage.presignPut('a'.repeat(64), 'jpg', 'image/jpeg')
  assert.equal(signed.provider, 'cos')
  assert.equal(signed.method, 'PUT')
  assert.match(signed.url, /test-bucket-123/)
  assert.match(signed.url, /q-signature=/)
  assert.equal(signed.url.includes('test-secret-key'), false)
})

test('cloud service stores a snapshot, recognizes a label, writes recognition back, reviews, and exports', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'sample-code-ocr-cloud-'))
  const port = await freePort()
  const fakePort = await freePort()
  const token = 'test-app-token-0123456789'
  const vision = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ rotation: 0, candidates: [{ text: 'LQ123456', confidence: 0.97 }, { text: 'LQ123458', confidence: 0.02 }] }) } }] }))
    })
  })
  await new Promise((resolve) => vision.listen(fakePort, '127.0.0.1', resolve))
  const server = spawn(process.execPath, ['server/index.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dir, APP_TOKEN: token,
      INVITE_CODES: 'invite-test-code', VISION_API_BASE: `http://127.0.0.1:${fakePort}`,
      VISION_API_KEY: 'test-key', VISION_MODEL: 'test-vision',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  server.stdout.on('data', (chunk) => { output += chunk })
  server.stderr.on('data', (chunk) => { output += chunk })
  try {
    await waitFor(`http://127.0.0.1:${port}/api/health`)
    const base = `http://127.0.0.1:${port}`
    const photo = makeJpeg()
    const hash = createHash('sha256').update(photo).digest('hex')
    const dataUrl = `data:image/jpeg;base64,${photo.toString('base64')}`
    const appHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const presign = await fetch(`${base}/api/app/photos/presign`, { method: 'POST', headers: appHeaders, body: JSON.stringify({ hash, ext: 'jpg', size: photo.length }) })
    assert.equal(presign.status, 200)
    const signed = await presign.json()
    assert.equal(signed.provider, 'local')
    assert.match(signed.url, /\/api\/photos\//)
    const upload = await fetch(`${base}/api/photos/${hash}`, { method: 'PUT', headers: appHeaders, body: JSON.stringify({ dataUrl }) })
    assert.equal(upload.status, 200)

    const snapshot = {
      name: 'Test Phone',
      state: {
        revision: 1,
        projects: [{ id: 'project-1', name: 'Test Project' }],
        boxes: [{ id: 'box-1', projectId: 'project-1', name: 'Test Box', rows: 9, cols: 9 }],
        samples: [{ id: 'sample-1', boxId: 'box-1', slot: 0, code: null, source: 'photo', image: { id: hash, ext: 'jpg' }, history: [], recognition: null }],
        containers: [],
      },
      photos: { 'sample-1': hash },
    }
    const getBefore = await fetch(`${base}/api/devices/device-1/snapshot`, { headers: appHeaders })
    assert.deepEqual(await getBefore.json(), { digest: null, revision: null })
    const put = await fetch(`${base}/api/devices/device-1/snapshot`, { method: 'PUT', headers: appHeaders, body: JSON.stringify({ snapshot, expectedDigest: null }) })
    assert.equal(put.status, 200)
    const digest = (await put.json()).digest
    const snapshotMirror = JSON.parse(await readFile(path.join(dir, 'records', 'snapshots', 'device-1.json'), 'utf8'))
    assert.equal(snapshotMirror.snapshot.name, 'Test Phone')
    assert.equal(snapshotMirror.snapshot.state.samples[0].id, 'sample-1')

    const invalidInvite = await fetch(`${base}/api/auth/invite`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'wrong', name: 'Reviewer' }) })
    assert.equal(invalidInvite.status, 401)
    const login = await fetch(`${base}/api/auth/invite`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'invite-test-code', name: 'Reviewer' }) })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]

    const overview = await (await fetch(`${base}/api/web/overview`, { headers: { Cookie: cookie } })).json()
    assert.equal(overview.devices[0].boxes[0].pending, 1)
    assert.equal(overview.devices[0].boxes[0].withImage, 1)

    const jobResponse = await fetch(`${base}/api/web/recognize`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId: 'device-1', boxId: 'box-1' }) })
    const job = (await jobResponse.json()).job
    let finished = job
    for (let i = 0; i < 80 && finished.status === 'running'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      finished = (await (await fetch(`${base}/api/web/jobs/${job.id}`, { headers: { Cookie: cookie } })).json()).job
    }
    assert.equal(finished.status, 'done')
    assert.equal(finished.done, 1)

    const state = await (await fetch(`${base}/api/web/state?device=device-1`, { headers: { Cookie: cookie } })).json()
    assert.equal(state.samples[0].code, 'LQ123456')
    assert.equal(state.samples[0].recognition.status, 'assigned')
    assert.equal(state.samples[0].recognition.candidates[0].text, 'LQ123456')
    assert.ok(state.samples[0].photo.url.startsWith('/api/web/images/'))

    const appRecognitions = await (await fetch(`${base}/api/app/recognitions?device=device-1`, { headers: appHeaders })).json()
    assert.equal(appRecognitions.recognitions[0].recognition.status, 'assigned')

    const review = await fetch(`${base}/api/web/review`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId: 'device-1', sampleId: 'sample-1', code: 'LQ999999' }) })
    assert.equal(review.status, 200)
    const reviewed = await (await fetch(`${base}/api/app/recognitions?device=device-1`, { headers: appHeaders })).json()
    assert.equal(reviewed.recognitions[0].code, 'LQ999999')
    assert.equal(reviewed.recognitions[0].recognition.status, 'confirmed')
    const recognitionMirror = JSON.parse(await readFile(path.join(dir, 'records', 'recognitions', 'device-1.json'), 'utf8'))
    assert.equal(recognitionMirror.recognitions[0].code, 'LQ999999')

    const exported = await fetch(`${base}/api/web/export?device=device-1`, { headers: { Cookie: cookie } })
    const csv = await exported.text()
    assert.match(csv, /LQ999999/)

    const image = await fetch(`${base}/api/web/images/${hash}.jpg`, { headers: { Cookie: cookie } })
    assert.equal(image.status, 200)
    assert.equal(image.headers.get('content-type'), 'image/jpeg')

    const merged = await fetch(`${base}/api/app/state?device=device-1`, { headers: appHeaders })
    assert.equal((await merged.json()).samples[0].code, 'LQ999999')
    assert.equal(digest.length, 64)
  } finally {
    server.kill('SIGTERM')
    vision.close()
    await rm(dir, { recursive: true, force: true })
  }
})
