'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')

global.Blob = global.Blob || require('node:buffer').Blob
global.window = {}
require('../js/kernel/namespace.js')
require('../js/kernel/resource-path.js')
require('../js/kernel/asar-archive.js')
require('../tools/asar-decrypt.js')

const Tool = window.__dcAsarDecryptTool
const { AsarArchive } = window.DCWeb

function encryptDcEncV1(publicKey, plaintext) {
  const aesKey = crypto.randomBytes(32)
  const iv = crypto.randomBytes(16)
  const info = Buffer.concat([aesKey, iv])
  const encKey = crypto.publicEncrypt({
    key: publicKey,
    padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha1',
  }, info)
  const cipher = crypto.createCipheriv('aes-256-cbc', aesKey, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const signature = Buffer.from('DC_ENC_v1', 'ascii')
  const keyLength = Buffer.alloc(4)
  keyLength.writeUInt32BE(encKey.length, 0)
  return Buffer.concat([signature, keyLength, encKey, encrypted])
}

function packFixture(entries) {
  const sorted = entries.slice().sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  let offset = 0
  const tree = {}
  for (const entry of sorted) {
    const parts = entry.path.split('/')
    let node = tree
    for (let index = 0; index < parts.length; index++) {
      if (index === parts.length - 1) {
        node[parts[index]] = { offset: String(offset), size: entry.data.length }
      } else {
        if (!node[parts[index]]) node[parts[index]] = { files: {} }
        node = node[parts[index]].files
      }
    }
    offset += entry.data.length
  }
  const json = JSON.stringify({ files: tree })
  const jsonBytes = Buffer.from(json, 'utf8')
  const headerSize = Math.ceil((16 + jsonBytes.length) / 4) * 4
  const header = Buffer.alloc(headerSize)
  header.writeUInt32LE(4, 0)
  header.writeUInt32LE(headerSize, 4)
  header.writeUInt32LE(jsonBytes.length + 8, 8)
  header.writeUInt32LE(jsonBytes.length, 12)
  jsonBytes.copy(header, 16)
  return Buffer.concat([header].concat(sorted.map((entry) => Buffer.from(entry.data))))
}

async function main() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const privatePem = privateKey.export({ format: 'pem', type: 'pkcs1' })
  const reversedKey = privatePem
    .replace(/-----[^-]+-----/g, '')
    .replace(/\s+/g, '')
    .split('')
    .reverse()
    .join('')

  assert.equal(Tool.deobfuscateKey(reversedKey), privatePem.trim())
  const parsedKey = Tool.parsePemPrivateKey(privatePem)
  assert.equal(Tool.buildPatterns('*.png,*.txt').length, 2)
  assert.equal(Tool.shouldDecrypt('bg.png', { ENCRYPT_WHITELIST: '*.png,*.txt', ENCRYPT_BLACKLIST: '*.mp3' }), true)
  assert.equal(Tool.shouldDecrypt('audio.mp3', { ENCRYPT_WHITELIST: '*.png,*.txt', ENCRYPT_BLACKLIST: '*.mp3' }), false)
  assert.equal(Tool.shouldDecrypt('mods.json', { ENCRYPT_WHITELIST: '*.png,*.txt', ENCRYPT_BLACKLIST: '*.mp3' }), false)

  const secretText = Buffer.from('这是被加密的剧本文本', 'utf8')
  const background = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  const plainNote = Buffer.from('白名单内但未加密的文件', 'utf8')
  const manifest = Buffer.from(JSON.stringify({ id: 'fixture', name: 'fixture' }), 'utf8')
  const envText = [
    '# encrypted mod fixture',
    'PRIVATE_KEY_B64=' + reversedKey,
    'ENCRYPT_WHITELIST=*.png,*.txt',
    'ENCRYPT_BLACKLIST=*.mp3',
    '',
  ].join('\n')
  const fixtureEntries = [
    { data: Buffer.from(envText, 'utf8'), path: '.env' },
    { data: manifest, path: 'mods.json' },
    { data: encryptDcEncV1(publicKey, secretText), path: 'data/text/secret.txt' },
    { data: encryptDcEncV1(publicKey, background), path: 'data/image/bg.png' },
    { data: plainNote, path: 'data/text/plain.txt' },
    { data: Buffer.from('跳过规则的文件', 'utf8'), path: 'data/audio/skip.mp3' },
  ]

  const fixtureBlob = new Blob([packFixture(fixtureEntries)])
  const archive = await AsarArchive.open(fixtureBlob)
  assert.equal(archive.has('.env'), true)
  const env = Tool.parseEnv(await archive.readText('.env'))
  assert.equal(Tool.deobfuscateKey(env.PRIVATE_KEY_B64), privatePem.trim())

  const output = []
  const paths = archive.list().sort()
  for (const path of paths) {
    const bytes = new Uint8Array(await (await archive.getBlobByPath(path)).arrayBuffer())
    const fileName = path.split('/').pop()
    let data = bytes
    if (Tool.shouldDecrypt(fileName, env)) {
      const decrypted = Tool.decryptDcEncV1(bytes, parsedKey)
      if (decrypted) data = decrypted
    }
    output.push({ data, path })
  }

  const expected = {
    'data/image/bg.png': background,
    'data/text/plain.txt': plainNote,
    'data/text/secret.txt': secretText,
  }
  for (const path of Object.keys(expected)) {
    const entry = output.find((item) => item.path === path)
    assert.ok(entry, 'missing output entry ' + path)
    assert.deepEqual(Buffer.from(entry.data), expected[path])
  }

  const packed = Tool.repackAsar(output)
  assert.ok(packed.blob.size > 0)
  const repacked = await AsarArchive.open(packed.blob)
  assert.deepEqual(repacked.list().sort(), paths)
  for (const path of Object.keys(expected)) {
    const blob = repacked.getBlobByPath(path)
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), expected[path])
  }
  assert.equal(await repacked.readText('mods.json'), manifest.toString('utf8'))
  assert.equal(await repacked.readText('.env'), envText)

  console.log('ASAR decrypt tool tests passed')
}

main().catch(function (error) {
  console.error(error)
  process.exitCode = 1
})
