import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const SESSION_COOKIE = 'ocr_session'
const SESSION_DAYS = 7

export function parseCookies(header) {
  const result = {}
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    result[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim())
  }
  return result
}

export function cookieHeader(name, value, config, maxAge = 0) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax']
  if (config.secureCookies) parts.push('Secure')
  if (maxAge) parts.push(`Max-Age=${maxAge}`)
  return parts.join('; ')
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const safeEqual = (a, b) => {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  return left.length === right.length && timingSafeEqual(left, right)
}

export function createSession(db, reviewer, config) {
  const token = randomBytes(32).toString('base64url')
  const now = new Date()
  const expires = new Date(now.getTime() + SESSION_DAYS * 24 * 60 * 60 * 1000)
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now.toISOString())
  db.prepare('INSERT INTO sessions (token_hash, reviewer, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(sha256(token), reviewer, now.toISOString(), expires.toISOString())
  return { token, maxAge: SESSION_DAYS * 24 * 60 * 60, expiresAt: expires.toISOString(), cookie: cookieHeader(SESSION_COOKIE, token, config, SESSION_DAYS * 24 * 60 * 60) }
}

export function reviewerFromRequest(req, db) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]
  if (!token) return null
  const row = db.prepare('SELECT reviewer, expires_at FROM sessions WHERE token_hash = ?').get(sha256(token))
  if (!row) return null
  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token))
    return null
  }
  return row.reviewer
}

export function requireWeb(req, res, db) {
  const reviewer = reviewerFromRequest(req, db)
  if (!reviewer) {
    sendJson(res, 401, { error: '请先输入邀请码进入' })
    return null
  }
  return reviewer
}

export function inviteAccepted(db, config, code) {
  const supplied = String(code || '').trim()
  if (!supplied) return false
  const configured = config.inviteCodes.some(value => safeEqual(value, supplied))
  if (configured) return true
  const row = db.prepare('SELECT code FROM invites WHERE code = ?').get(supplied)
  return Boolean(row)
}

export function requireApp(req, res, config) {
  if (!config.appToken) {
    sendJson(res, 503, { error: 'APP_TOKEN 尚未配置' })
    return false
  }
  const authorization = req.headers.authorization
  const legacy = req.headers['oai-sites-authorization']
  for (const header of [authorization, legacy]) {
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) continue
    if (safeEqual(header.slice(7), config.appToken)) return true
  }
  sendJson(res, 401, { error: '未授权' })
  return false
}

export function sendJson(res, status, value, extra = {}) {
  const text = JSON.stringify(value)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra })
  res.end(text)
}

export { SESSION_COOKIE }
