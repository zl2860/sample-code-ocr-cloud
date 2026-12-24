/**
 * Turn noisy OCR strings into plausible tube-code candidates.
 *
 * Handwritten labels in practice confuse 1 with /, |, : and (, 2 with >,
 * 5 with S, 0 with O, and 8 with # or B. The raw OCR result is never thrown
 * away: it produces several candidates whose provenance is recorded so the
 * CSV can show multiple plausible readings without silently rewriting one.
 */

const PUNCTUATION = new Map([
  ['/', '1'], ['\\', '1'], ['|', '1'], ['¦', '1'], [':', '1'], [';', '1'], ['!', '1'],
  ['(', '1'], ['[', '1'], ['{', '1'], ['+', '1'], ['=', '1'], ['~', '1'], ['`', '1'],
  ['>', '2'], ['<', '2'], ['#', '8'], ['@', '0'], ['$', '5'],
  ['\u2022', ''], ['\u00B7', ''], ['\u22C5', ''], ['。', ''], ['、', ''], ['.', ''], [',', ''], ["'", ''],
  ['"', ''], ['“', ''], ['”', ''], ['‘', ''], ['’', ''], ['_', ''], [' ', ''],
])

const DIGIT_CONFUSIONS = new Map([
  ['O', '0'], ['S', '5'], ['B', '8'], ['I', '1'], ['L', '1'], ['Z', '2'],
  ['G', '6'], ['T', '7'], ['A', '4'], ['D', '0'], ['Q', '0'], ['J', '1'],
])

const BLACKLIST = new Set([
  'IMEC', 'IME', 'MEC', 'M', 'L', 'C', 'ML', 'MM', 'MC', 'MI', 'TUBE', 'TUBES',
])

const LQ_PREFIX_ALIASES = new Set(['LQ', '1Q', 'IQ', 'CQ', 'GQ', 'LF', 'IF', '1F', 'L8', 'I8', 'L9', 'LG', 'WB'])

function cleanRaw(raw) {
  return String(raw ?? '')
    .normalize('NFKC')
    .replace(/[\u00a0\u2007\u202f]/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
}

function alnumOnly(text) {
  return text.replace(/[^A-Za-z0-9]/g, '')
}

function mapPunctuation(text) {
  let out = ''
  for (const char of text) {
    if (/[A-Za-z0-9]/.test(char)) out += char
    else if (PUNCTUATION.has(char)) out += PUNCTUATION.get(char)
    // CJK and all other decorative characters are discarded. Tube labels are
    // alphanumeric codes; keeping CJK words only creates noise for this task.
  }
  return out.replace(/[^A-Za-z0-9]/g, '')
}

function digitizeSuffix(value) {
  const match = /^([A-Za-z]{1,4})(\d.*)$/.exec(value)
  const prefix = match ? match[1] : ''
  const rest = match ? match[2] : value
  if (!/\d/.test(rest)) return value
  let out = prefix
  for (const char of rest) {
    if (/[A-Za-z]/.test(char)) out += DIGIT_CONFUSIONS.get(char.toUpperCase()) ?? char
    else out += char
  }
  return out
}

function withPrefixVariant(value, variants) {
  const match = /^([A-Za-z0-9]{2})(\d.*)$/.exec(value)
  if (!match) return
  const prefix = match[1].toUpperCase()
  if (prefix === 'LQ') return
  if (LQ_PREFIX_ALIASES.has(prefix)) {
    addVariant(variants, `LQ${match[2]}`, 0.8, 'lq-prefix')
  }
}

function addVariant(map, value, quality, mode) {
  if (typeof value !== 'string') return
  const normalized = value.toUpperCase()
  if (!/^[A-Z0-9]{3,24}$/.test(normalized)) return
  if (BLACKLIST.has(normalized)) return
  const hasDigit = /\d/.test(normalized)
  if (!hasDigit && normalized.length < 5) return
  if (!hasDigit && /^[A-Z]+$/.test(normalized) && normalized.length <= 4) return
  const previous = map.get(normalized)
  if (!previous || quality > previous.quality) {
    map.set(normalized, { value: normalized, quality, mode })
  }
}

/**
 * Return de-duplicated plausible code values for one OCR observation.
 * Ambiguous hyphen/period punctuation can produce separate variants.
 */
export function codeCandidates(rawText) {
  const raw = cleanRaw(rawText)
  if (raw === '') return []
  const variants = new Map()

  const compact = raw.replace(/\s+/g, '')
  if (/^[A-Za-z0-9]+$/.test(compact)) {
    addVariant(variants, compact, 1.0, 'direct')
    addVariant(variants, digitizeSuffix(compact), /\d/.test(compact) ? 0.82 : 1.0, 'digitized')
    withPrefixVariant(compact, variants)
  }

  const mapped = mapPunctuation(raw)
  addVariant(variants, mapped, 0.9, 'punctuation')
  if (/\d/.test(mapped)) addVariant(variants, digitizeSuffix(mapped), 0.82, 'digitized')
  withPrefixVariant(mapped, variants)

  // Keep punctuation as meaningful alternatives instead of always deleting
  // it. A handwritten 2 is sometimes read as "-" and a 1 as "-" as well.
  if (compact.includes('-')) {
    addVariant(variants, compact.replaceAll('-', ''), 0.82, 'hyphen-removed')
    addVariant(variants, compact.replaceAll('-', '1'), 0.76, 'hyphen-as-1')
    addVariant(variants, compact.replaceAll('-', '2'), 0.76, 'hyphen-as-2')
  }
  if (compact.includes('+')) {
    addVariant(variants, compact.replaceAll('+', '4'), 0.72, 'plus-as-4')
  }

  // A leading LQ is common on tube labels, but a lone L followed by digits can
  // also be a truncated LQ. Add the hypothesis without making it primary.
  if (/^L\d/.test(compact)) {
    addVariant(variants, `LQ${compact.slice(1)}`, 0.64, 'lq-expanded')
  }

  return [...variants.values()]
}

export function isBlacklistedCode(value) {
  return BLACKLIST.has(String(value).toUpperCase())
}

/**
 * A small, transparent preference for code-like strings over generic words.
 * This is used only to break ties between observed candidates.
 */
export function codeLikeness(value) {
  let score = 1
  if (/\d/.test(value)) score += 0.22
  if (/^LQ\d/i.test(value)) score += 0.1
  if (value.length >= 6 && value.length <= 12) score += 0.08
  if (value.length < 5) score -= 0.25
  if (/^[A-Z]+$/.test(value)) score -= 0.2
  return score
}
