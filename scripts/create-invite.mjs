import { loadConfig } from '../server/config.mjs'
import { openDatabase } from '../server/db.mjs'
import { randomBytes } from 'node:crypto'

const config = loadConfig()
const db = openDatabase(config)
const code = process.argv[2] || `ocr-${randomBytes(4).toString('hex')}`
const note = process.argv.slice(3).join(' ') || ''
db.prepare('INSERT INTO invites (code, created_at, note) VALUES (?, ?, ?) ON CONFLICT(code) DO UPDATE SET note = excluded.note').run(code, new Date().toISOString(), note)
console.log(code)
