import { prepareImageVariants } from '../lib/images.mjs'
import { normalizeHandwriting, HANDWRITING_THRESHOLD } from '../lib/handwriting.mjs'

const MAX_CANDIDATES = 2
const codeKey = (value) => String(value ?? '').normalize('NFKC').trim().toLocaleUpperCase('en-US')
const MODEL_TIMEOUT_MS = 120_000

function extractJson(text) {
  const source = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  try { return JSON.parse(source) } catch {}
  const start = source.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < source.length; i++) {
    const ch = source[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) {
      try { return JSON.parse(source.slice(start, i + 1)) } catch { return null }
    }
  }
  return null
}

function numericConfidence(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 1 && value <= 100) return value / 100
    return Math.min(1, Math.max(0, value))
  }
  if (typeof value === 'string') {
    const parsed = Number(value.replace('%', ''))
    if (!Number.isFinite(parsed)) return 0
    return parsed > 1 && parsed <= 100 ? parsed / 100 : Math.min(1, Math.max(0, parsed))
  }
  return 0
}

function normalizeCandidates(value) {
  const raw = Array.isArray(value) ? value : []
  const byText = new Map()
  for (const item of raw) {
    const text = String(item?.text ?? item?.code ?? '').normalize('NFKC').trim().toUpperCase()
    if (!text || text.length > 120) continue
    const confidence = numericConfidence(item?.confidence)
    const previous = byText.get(text)
    if (!previous || confidence > previous.confidence) byText.set(text, { text, confidence })
  }
  const sorted = [...byText.values()].sort((a, b) => b.confidence - a.confidence).slice(0, MAX_CANDIDATES)
  const total = sorted.reduce((sum, item) => sum + item.confidence, 0)
  if (total > 1) {
    for (const item of sorted) item.confidence = item.confidence / total
  }
  return sorted
}

function parseAnswer(text) {
  const data = extractJson(text)
  if (!data) return { candidates: [], rotation: 0, raw: text }
  const candidates = normalizeCandidates(Array.isArray(data.candidates) ? data.candidates : [
    ...(data.code ? [{ text: data.code, confidence: numericConfidence(data.confidence) }] : []),
    ...(Array.isArray(data.alternatives) ? data.alternatives.map(item => ({ text: typeof item === 'string' ? item : item?.text, confidence: numericConfidence(item?.confidence) })) : []),
  ])
  const rotation = [0, 90, 180, 270].includes(Number(data.rotation)) ? Number(data.rotation) : 0
  return { candidates, rotation, raw: text }
}

function promptFor(prepared, knownCodes, verification = false, first = null) {
  const references = [...new Set(knownCodes.map(code => String(code || '').trim()).filter(Boolean))].slice(0, 24)
  const lines = [
    '你是一个样本管标签识别器。',
    '请只读取图片中被手拿着的那支管子上的手写编号，不要读背景里其他管子的标签。',
    prepared.cropped
      ? '下面四张图是同一张标签裁剪图，依次顺时针旋转 0、90、180、270 度。只有其中一个方向适合阅读。请先找出文字方向正常的那张，再从左到右读取。'
      : '这张图没有预先裁切或旋转。请读取目标标签；如果文字方向倒置，请按你能正确读出的方向读取。',
    '编号可能由数字和字母组成，很多以 LQ 开头，例如 LQ1989126、LQ19960601、LQ2401518。字母也可能是其他前缀。',
    references.length ? `同盒已有编号（仅作格式参考，不要照抄）：${references.join('、')}。` : '同盒暂无已有编号，请以标签上实际看到的字符为准。',
  ]
  if (verification && first) {
    lines.push('这是对同一条标签的第二次独立核对。')
    lines.push(`第一遍候选：${first.candidates.length ? first.candidates.map(item => `${item.text}（${Math.round(item.confidence * 100)}%）`).join('、') : '无'}。`)
    lines.push('第一遍结果仅供参考，可能全部错误，不要盲从；必须以你这次在图中实际看到的字符为准。')
    lines.push('请特别区分 0/O、1/7、3/8、5/S、8/B、LQ/WB/LG 等易混字符，并逐位核对。')
  }
  lines.push(
    '只返回一个 JSON 对象，不要 Markdown 代码块或其他文字：',
    '{"rotation":0,"candidates":[{"text":"最可能编号","confidence":0.97},{"text":"最多一个其他合理读数","confidence":0.02}]}',
    'candidates 最多 2 个，confidence 是 0 到 1 之间的小数，两个候选的 confidence 总和不能超过 1。',
    'rotation 只能填 0、90、180、270，表示你选择的那张图的旋转角度。',
    '如果看不到目标标签或完全无法辨认，candidates 返回空数组，confidence 总和为 0。',
  )
  return lines.join('\n')
}

async function callVision(config, variants, prompt) {
  if (!config.visionReady) throw new Error('视觉模型尚未配置')
  const content = [
    { type: 'text', text: prompt },
    ...variants.map(variant => ({
      type: 'image_url',
      image_url: { url: `data:${variant.mediaType};base64,${Buffer.from(variant.data).toString('base64')}` },
    })),
  ]
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS)
  try {
    const response = await fetch(`${config.vision.base.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.vision.key}` },
      body: JSON.stringify({
        model: config.vision.model,
        messages: [{ role: 'user', content }],
        max_tokens: config.vision.maxTokens,
        temperature: 0,
      }),
      signal: controller.signal,
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`视觉模型返回 ${response.status}${detail ? `：${detail.slice(0, 300)}` : ''}`)
    }
    const data = await response.json()
    const text = data.choices?.[0]?.message?.content
    if (typeof text !== 'string') throw new Error('视觉模型没有返回文本')
    return text
  } finally {
    clearTimeout(timer)
  }
}

export async function recognizeImage({ config, bytes, filename = 'label.jpg', knownCodes = [] }) {
  const prepared = prepareImageVariants(bytes, filename)
  const firstRaw = await callVision(config, prepared.variants, promptFor(prepared, knownCodes, false))
  const first = parseAnswer(firstRaw)
  let final = first
  if (!first.candidates.length || first.candidates[0].confidence < HANDWRITING_THRESHOLD || (first.candidates[0].confidence - (first.candidates[1]?.confidence || 0)) < 0.2) {
    try {
      const secondRaw = await callVision(config, prepared.variants, promptFor(prepared, knownCodes, true, first))
      const second = parseAnswer(secondRaw)
      final = { candidates: normalizeCandidates([...first.candidates, ...second.candidates]), rotation: second.rotation || first.rotation, raw: `${first.raw}\n---\n${second.raw}` }
    } catch {
      // A failed verification pass leaves the first pass as the result.
    }
  }
  let normalized
  try {
    normalized = normalizeHandwriting({ candidates: final.candidates })
  } catch {
    normalized = normalizeHandwriting({ candidates: [] })
  }
  const duplicate = normalized.candidates[0] && knownCodes.some(code => codeKey(code) === codeKey(normalized.candidates[0].text))
  if (duplicate) {
    normalized.status = 'review'
    normalized.issue = '候选编号已存在，请人工核对'
  }
  const recognition = {
    ...normalized,
    model: config.vision.model,
    at: new Date().toISOString(),
  }
  return {
    recognition,
    code: recognition.status === 'assigned' ? recognition.candidates[0].text : null,
    source: recognition.status === 'assigned' ? 'handwriting' : null,
    rotation: final.rotation,
  }
}

export { MAX_CANDIDATES }
