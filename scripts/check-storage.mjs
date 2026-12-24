import { loadConfig } from '../server/config.mjs'
import { createStorage } from '../server/storage.mjs'

const config = loadConfig()
const storage = createStorage(config)
const name = 'checks/storage-probe.json'
const body = { at: new Date().toISOString(), source: 'sample-code-ocr-cloud' }
try {
  await storage.putJson(name, body)
  const read = await storage.getJson(name)
  if (read.source !== body.source) throw new Error('写入后读回的内容不一致')
  console.log(`storage_ok provider=${storage.kind} cosConfigured=${config.cosReady}`)
  console.log(`probe=${config.cosReady ? config.cos.recordPrefix + name : `.data/records/${name}`}`)
} catch (error) {
  console.error(`storage_failed provider=${storage.kind}: ${error.message}`)
  process.exitCode = 1
}
