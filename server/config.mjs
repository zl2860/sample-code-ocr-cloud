import path from 'node:path'

function bool(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase())
}

const list = (value) => String(value || '').split(',').map(item => item.trim()).filter(Boolean)

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.DATA_DIR || '.data')
  const cos = {
    secretId: env.COS_SECRET_ID || '',
    secretKey: env.COS_SECRET_KEY || '',
    bucket: env.COS_BUCKET || '',
    region: env.COS_REGION || 'ap-guangzhou',
    prefix: env.COS_PREFIX || 'images/',
    recordPrefix: env.COS_RECORD_PREFIX || 'records/',
  }
  const cosReady = Boolean(cos.secretId && cos.secretKey && cos.bucket && cos.region)
  const vision = {
    base: env.VISION_API_BASE || '',
    key: env.VISION_API_KEY || '',
    model: env.VISION_MODEL || '',
    maxTokens: Number(env.VISION_MAX_TOKENS || 700),
  }
  return {
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 8790),
    publicOrigin: String(env.PUBLIC_ORIGIN || '').replace(/\/$/, ''),
    dataDir,
    inviteCodes: list(env.INVITE_CODES || env.INVITE_CODE),
    appToken: env.APP_TOKEN || '',
    cos,
    cosReady,
    vision,
    visionReady: Boolean(vision.base && vision.key && vision.model),
    secureCookies: /^https:\/\//i.test(env.PUBLIC_ORIGIN || ''),
    allowInsecureLocal: bool(env.ALLOW_INSECURE_LOCAL),
    limits: {
      snapshotBytes: Number(env.MAX_SNAPSHOT_BYTES || 4 * 1024 * 1024),
      photoBytes: Number(env.MAX_PHOTO_BYTES || 3 * 1024 * 1024),
      photoDecodedBytes: Number(env.MAX_PHOTO_DECODED_BYTES || 2 * 1024 * 1024),
    },
  }
}
