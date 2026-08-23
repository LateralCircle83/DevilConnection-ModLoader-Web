;(function (global) {
  'use strict'

  var ENCRYPT_SIG = 'DC_ENC_v1'
  var OAEP_HASH_LENGTH = 20
  var OAEP_MIN_MESSAGE_BYTES = 48
  var BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

  function base64ToBytes(value) {
    var text = String(value).replace(/[^A-Za-z0-9+/=]/g, '')
    var output = []
    var buffer = 0
    var bits = 0
    for (var index = 0; index < text.length; index++) {
      if (text.charAt(index) === '=') break
      buffer = (buffer << 6) | BASE64_ALPHABET.indexOf(text.charAt(index))
      bits += 6
      if (bits >= 8) {
        bits -= 8
        output.push((buffer >> bits) & 0xff)
      }
    }
    return new Uint8Array(output)
  }

  function rotl32(value, bits) {
    return ((value << bits) | (value >>> (32 - bits))) >>> 0
  }

  function sha1(bytes) {
    var source = new Uint8Array(bytes)
    var bitLength = source.length * 8
    var paddedLength = Math.ceil((source.length + 9) / 64) * 64
    var padded = new Uint8Array(paddedLength)
    padded.set(source)
    padded[source.length] = 0x80
    var view = new DataView(padded.buffer)
    view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false)
    view.setUint32(paddedLength - 4, bitLength >>> 0, false)

    var h0 = 0x67452301
    var h1 = 0xefcdab89
    var h2 = 0x98badcfe
    var h3 = 0x10325476
    var h4 = 0xc3d2e1f0
    var words = new Uint32Array(80)
    for (var offset = 0; offset < paddedLength; offset += 64) {
      for (var index = 0; index < 16; index++) words[index] = view.getUint32(offset + index * 4, false)
      for (index = 16; index < 80; index++) {
        words[index] = rotl32(words[index - 3] ^ words[index - 8] ^ words[index - 14] ^ words[index - 16], 1)
      }
      var a = h0
      var b = h1
      var c = h2
      var d = h3
      var e = h4
      for (index = 0; index < 80; index++) {
        var f
        var k
        if (index < 20) {
          f = (b & c) | (~b & d)
          k = 0x5a827999
        } else if (index < 40) {
          f = b ^ c ^ d
          k = 0x6ed9eba1
        } else if (index < 60) {
          f = (b & c) | (b & d) | (c & d)
          k = 0x8f1bbcdc
        } else {
          f = b ^ c ^ d
          k = 0xca62c1d6
        }
        var temp = (rotl32(a, 5) + f + e + k + words[index]) >>> 0
        e = d
        d = c
        c = rotl32(b, 30)
        b = a
        a = temp
      }
      h0 = (h0 + a) >>> 0
      h1 = (h1 + b) >>> 0
      h2 = (h2 + c) >>> 0
      h3 = (h3 + d) >>> 0
      h4 = (h4 + e) >>> 0
    }
    var output = new Uint8Array(20)
    var outView = new DataView(output.buffer)
    outView.setUint32(0, h0, false)
    outView.setUint32(4, h1, false)
    outView.setUint32(8, h2, false)
    outView.setUint32(12, h3, false)
    outView.setUint32(16, h4, false)
    return output
  }

  function mgf1(seed, length) {
    var output = new Uint8Array(length)
    var block = new Uint8Array(seed.length + 4)
    block.set(seed)
    var view = new DataView(block.buffer)
    var counter = 0
    var offset = 0
    while (offset < length) {
      view.setUint32(seed.length, counter, false)
      var digest = sha1(block)
      var take = Math.min(OAEP_HASH_LENGTH, length - offset)
      output.set(digest.subarray(0, take), offset)
      offset += take
      counter++
    }
    return output
  }

  function xorBytes(left, right) {
    var output = new Uint8Array(left.length)
    for (var index = 0; index < left.length; index++) output[index] = left[index] ^ right[index]
    return output
  }

  function bytesToBigInt(bytes) {
    var value = BigInt(0)
    for (var index = 0; index < bytes.length; index++) value = (value << BigInt(8)) | BigInt(bytes[index])
    return value
  }

  function bigIntToBytes(value, length) {
    var bytes = new Uint8Array(length)
    var current = BigInt(value)
    for (var index = length - 1; index >= 0; index--) {
      bytes[index] = Number(current & BigInt(0xff))
      current = current >> BigInt(8)
    }
    return bytes
  }

  function modPow(base, exponent, modulus) {
    var result = BigInt(1)
    var factor = base % modulus
    var power = exponent
    while (power > BigInt(0)) {
      if (power & BigInt(1)) result = (result * factor) % modulus
      factor = (factor * factor) % modulus
      power = power >> BigInt(1)
    }
    return result
  }

  function byteLengthOfBigInt(value) {
    var count = 1
    var current = BigInt(value)
    while (current >= BigInt(256)) {
      current = current >> BigInt(8)
      count++
    }
    return count
  }

  function readDerLength(bytes, offset) {
    var first = bytes[offset]
    if ((first & 0x80) === 0) return { length: first, next: offset + 1 }
    var count = first & 0x7f
    if (count === 0 || count > 4) throw new Error('不支持的 DER 长度编码')
    var length = 0
    for (var index = 0; index < count; index++) length = (length << 8) | bytes[offset + 1 + index]
    return { length: length, next: offset + 1 + count }
  }

  function parsePemPrivateKey(pem) {
    var body = String(pem || '')
      .replace(/-----BEGIN RSA PRIVATE KEY-----/g, '')
      .replace(/-----END RSA PRIVATE KEY-----/g, '')
      .replace(/\s+/g, '')
    var der = base64ToBytes(body)
    if (der.length < 2 || der[0] !== 0x30) throw new Error('RSA 私钥不是有效的 PKCS#1 DER 结构')
    var sequence = readDerLength(der, 1)
    var end = sequence.next + sequence.length
    if (end > der.length) throw new Error('RSA 私钥 DER 内容不完整')
    var offset = sequence.next
    var integers = []
    while (offset < end && integers.length < 9) {
      if (der[offset] !== 0x02) throw new Error('RSA 私钥结构异常')
      var length = readDerLength(der, offset + 1)
      integers.push(bytesToBigInt(der.subarray(length.next, length.next + length.length)))
      offset = length.next + length.length
    }
    if (integers.length < 9) throw new Error('RSA 私钥缺少参数')
    return {
      d: integers[3],
      dp: integers[6],
      dq: integers[7],
      e: integers[2],
      n: integers[1],
      p: integers[4],
      q: integers[5],
      qinv: integers[8],
    }
  }

  function deobfuscateKey(fakeKey) {
    if (!fakeKey) return null
    var content = String(fakeKey)
      .replace('-----BEGIN RSA PRIVATE KEY-----', '')
      .replace('-----END RSA PRIVATE KEY-----', '')
      .trim()
    var b64 = content.split('').reverse().join('')
    var lines = b64.match(/.{1,64}/g)
    if (!lines) return null
    return '-----BEGIN RSA PRIVATE KEY-----\n' + lines.join('\n') + '\n-----END RSA PRIVATE KEY-----'
  }

  function rsaOaepDecrypt(ciphertext, key) {
    var modulusLength = byteLengthOfBigInt(key.n)
    var block = new Uint8Array(modulusLength)
    var cipher = new Uint8Array(ciphertext)
    block.set(cipher.subarray(0, Math.min(cipher.length, modulusLength)), Math.max(0, modulusLength - cipher.length))
    var encrypted = bytesToBigInt(block)
    var message
    if (key.p && key.q && key.dp && key.dq && key.qinv) {
      var m1 = modPow(encrypted, key.dp, key.p)
      var m2 = modPow(encrypted, key.dq, key.q)
      var h = (key.qinv * (((m1 - m2) % key.p) + key.p)) % key.p
      message = m2 + key.q * h
    } else {
      message = modPow(encrypted, key.d, key.n)
    }
    var encoded = bigIntToBytes(message, modulusLength)
    if (encoded[0] !== 0x00) throw new Error('RSA-OAEP 解码失败：高位字节错误')
    var maskedSeed = encoded.subarray(1, 1 + OAEP_HASH_LENGTH)
    var maskedDb = encoded.subarray(1 + OAEP_HASH_LENGTH)
    var seed = xorBytes(maskedSeed, mgf1(maskedDb, OAEP_HASH_LENGTH))
    var db = xorBytes(maskedDb, mgf1(seed, maskedDb.length))
    var labelHash = sha1(new Uint8Array(0))
    for (var index = 0; index < OAEP_HASH_LENGTH; index++) {
      if (db[index] !== labelHash[index]) throw new Error('RSA-OAEP 解码失败：标签摘要不匹配')
    }
    var position = OAEP_HASH_LENGTH
    while (position < db.length && db[position] === 0) position++
    if (position >= db.length || db[position] !== 0x01) throw new Error('RSA-OAEP 解码失败：缺少分隔符')
    return db.subarray(position + 1)
  }

  var AES_SBOX = new Uint8Array([
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
    0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
    0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
    0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
    0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
    0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
    0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
    0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
    0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
    0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
    0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
  ])
  var AES_INV_SBOX = new Uint8Array(256)
  for (var sboxIndex = 0; sboxIndex < 256; sboxIndex++) AES_INV_SBOX[AES_SBOX[sboxIndex]] = sboxIndex

  function aesSubWord(word) {
    return ((AES_SBOX[(word >>> 24) & 0xff] << 24) |
      (AES_SBOX[(word >>> 16) & 0xff] << 16) |
      (AES_SBOX[(word >>> 8) & 0xff] << 8) |
      AES_SBOX[word & 0xff]) >>> 0
  }

  function aesXtime(value) {
    return ((value << 1) ^ ((value & 0x80) ? 0x1b : 0)) & 0xff
  }

  function aesMultiply(left, right) {
    var result = 0
    var a = left
    var b = right
    for (var index = 0; index < 8; index++) {
      if (b & 1) result ^= a
      var high = a & 0x80
      a = (a << 1) & 0xff
      if (high) a ^= 0x1b
      b >>= 1
    }
    return result
  }

  function aesExpandKey(key) {
    var nk = 8
    var rounds = 14
    var words = new Uint32Array(4 * (rounds + 1))
    for (var index = 0; index < nk; index++) {
      words[index] = (key[index * 4] << 24) | (key[index * 4 + 1] << 16) | (key[index * 4 + 2] << 8) | key[index * 4 + 3]
    }
    var rcon = 1
    for (index = nk; index < words.length; index++) {
      var temp = words[index - 1]
      if (index % nk === 0) {
        temp = ((temp << 8) | (temp >>> 24)) >>> 0
        temp = (aesSubWord(temp) ^ ((rcon << 24) >>> 0)) >>> 0
        rcon = aesXtime(rcon)
      } else if (index % nk === 4) {
        temp = aesSubWord(temp)
      }
      words[index] = (words[index - nk] ^ temp) >>> 0
    }
    var roundKeys = []
    for (var round = 0; round <= rounds; round++) {
      var block = new Uint8Array(16)
      for (var wordIndex = 0; wordIndex < 4; wordIndex++) {
        var word = words[round * 4 + wordIndex]
        block[wordIndex * 4] = (word >>> 24) & 0xff
        block[wordIndex * 4 + 1] = (word >>> 16) & 0xff
        block[wordIndex * 4 + 2] = (word >>> 8) & 0xff
        block[wordIndex * 4 + 3] = word & 0xff
      }
      roundKeys.push(block)
    }
    return roundKeys
  }

  function aesAddRoundKey(state, roundKey) {
    for (var index = 0; index < 16; index++) state[index] ^= roundKey[index]
  }

  function aesInvShiftRows(state) {
    var temp
    temp = state[13]
    state[13] = state[9]
    state[9] = state[5]
    state[5] = state[1]
    state[1] = temp
    temp = state[2]
    state[2] = state[10]
    state[10] = temp
    temp = state[6]
    state[6] = state[14]
    state[14] = temp
    temp = state[3]
    state[3] = state[7]
    state[7] = state[11]
    state[11] = state[15]
    state[15] = temp
  }

  function aesInvSubBytes(state) {
    for (var index = 0; index < 16; index++) state[index] = AES_INV_SBOX[state[index]]
  }

  function aesInvMixColumns(state) {
    for (var column = 0; column < 4; column++) {
      var base = column * 4
      var s0 = state[base]
      var s1 = state[base + 1]
      var s2 = state[base + 2]
      var s3 = state[base + 3]
      state[base] = aesMultiply(s0, 14) ^ aesMultiply(s1, 11) ^ aesMultiply(s2, 13) ^ aesMultiply(s3, 9)
      state[base + 1] = aesMultiply(s0, 9) ^ aesMultiply(s1, 14) ^ aesMultiply(s2, 11) ^ aesMultiply(s3, 13)
      state[base + 2] = aesMultiply(s0, 13) ^ aesMultiply(s1, 9) ^ aesMultiply(s2, 14) ^ aesMultiply(s3, 11)
      state[base + 3] = aesMultiply(s0, 11) ^ aesMultiply(s1, 13) ^ aesMultiply(s2, 9) ^ aesMultiply(s3, 14)
    }
  }

  function aesDecryptBlock(roundKeys, block) {
    var state = block.slice()
    aesAddRoundKey(state, roundKeys[14])
    for (var round = 13; round >= 1; round--) {
      aesInvShiftRows(state)
      aesInvSubBytes(state)
      aesAddRoundKey(state, roundKeys[round])
      aesInvMixColumns(state)
    }
    aesInvShiftRows(state)
    aesInvSubBytes(state)
    aesAddRoundKey(state, roundKeys[0])
    return state
  }

  function aesCbcDecrypt(ciphertext, key, iv) {
    var roundKeys = aesExpandKey(key)
    var plaintext = new Uint8Array(ciphertext.length)
    var previous = new Uint8Array(iv)
    for (var offset = 0; offset < ciphertext.length; offset += 16) {
      var block = ciphertext.subarray(offset, offset + 16)
      var decrypted = aesDecryptBlock(roundKeys, block)
      for (var index = 0; index < 16; index++) plaintext[offset + index] = decrypted[index] ^ previous[index]
      previous = block.slice()
    }
    var padding = plaintext[plaintext.length - 1]
    if (padding < 1 || padding > 16) throw new Error('AES-CBC 填充无效')
    for (var padIndex = 1; padIndex <= padding; padIndex++) {
      if (plaintext[plaintext.length - padIndex] !== padding) throw new Error('AES-CBC 填充无效')
    }
    return plaintext.subarray(0, plaintext.length - padding)
  }

  function hasSignature(bytes) {
    if (!bytes || bytes.length < ENCRYPT_SIG.length) return false
    for (var index = 0; index < ENCRYPT_SIG.length; index++) {
      if (bytes[index] !== ENCRYPT_SIG.charCodeAt(index)) return false
    }
    return true
  }

  function decryptDcEncV1(bytes, key) {
    if (!hasSignature(bytes) || bytes.length < ENCRYPT_SIG.length + 4) return null
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    var keyLength = view.getUint32(ENCRYPT_SIG.length, false)
    if (bytes.length < ENCRYPT_SIG.length + 4 + keyLength) return null
    var encryptedKey = bytes.subarray(ENCRYPT_SIG.length + 4, ENCRYPT_SIG.length + 4 + keyLength)
    var info
    try {
      info = rsaOaepDecrypt(encryptedKey, key)
    } catch (error) {
      return null
    }
    if (!info || info.length < OAEP_MIN_MESSAGE_BYTES) return null
    var aesKey = info.subarray(0, 32)
    var iv = info.subarray(32, 48)
    var cipher = bytes.subarray(ENCRYPT_SIG.length + 4 + keyLength)
    return aesCbcDecrypt(cipher, aesKey, iv)
  }

  function parseEnv(text) {
    var env = {}
    String(text || '').split(/\r?\n/).forEach(function (line) {
      var trimmed = line.trim()
      if (!trimmed || trimmed.charAt(0) === '#') return
      var index = trimmed.indexOf('=')
      if (index === -1) return
      env[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim()
    })
    return env
  }

  function buildPatterns(value) {
    return String(value || '').split(',').filter(Boolean).map(function (item) {
      var trimmed = item.trim()
      var pattern = trimmed.charAt(0) === '*' ? '.' + trimmed : trimmed
      try {
        return new RegExp(pattern, 'i')
      } catch (error) {
        return null
      }
    }).filter(Boolean)
  }

  function shouldDecrypt(fileName, env) {
    var blackList = buildPatterns(env && env.ENCRYPT_BLACKLIST)
    for (var index = 0; index < blackList.length; index++) {
      if (blackList[index].test(fileName)) return false
    }
    var whiteList = buildPatterns(env && env.ENCRYPT_WHITELIST)
    if (!whiteList.length) return true
    for (var whiteIndex = 0; whiteIndex < whiteList.length; whiteIndex++) {
      if (whiteList[whiteIndex].test(fileName)) return true
    }
    return false
  }

  function repackAsar(entries) {
    var sorted = entries.slice().sort(function (left, right) {
      return left.path < right.path ? -1 : left.path > right.path ? 1 : 0
    })
    var offset = 0
    var tree = {}
    sorted.forEach(function (entry) {
      var parts = entry.path.split('/')
      var node = tree
      for (var index = 0; index < parts.length; index++) {
        if (index === parts.length - 1) {
          node[parts[index]] = { offset: String(offset), size: entry.data.length }
        } else {
          if (!node[parts[index]]) node[parts[index]] = { files: {} }
          node = node[parts[index]].files
        }
      }
      offset += entry.data.length
    })
    var json = JSON.stringify({ files: tree })
    var jsonBytes = new TextEncoder().encode(json)
    var headerSize = Math.ceil((16 + jsonBytes.length) / 4) * 4
    var header = new Uint8Array(headerSize)
    var view = new DataView(header.buffer)
    view.setUint32(0, 4, true)
    view.setUint32(4, headerSize, true)
    view.setUint32(8, jsonBytes.length + 8, true)
    view.setUint32(12, jsonBytes.length, true)
    header.set(jsonBytes, 16)
    var parts = [header]
    sorted.forEach(function (entry) { parts.push(entry.data) })
    return {
      blob: new Blob(parts),
      entries: sorted,
      headerSize: headerSize,
      size: headerSize + offset,
    }
  }

  global.__dcAsarDecryptTool = {
    buildPatterns: buildPatterns,
    decryptDcEncV1: decryptDcEncV1,
    deobfuscateKey: deobfuscateKey,
    parseEnv: parseEnv,
    parsePemPrivateKey: parsePemPrivateKey,
    repackAsar: repackAsar,
    shouldDecrypt: shouldDecrypt,
  }

  if (!global.document) return

  var elements = {}
  var state = {
    outputBlob: null,
    outputName: '',
    records: [],
    running: false,
    stopRequested: false,
  }

  function byId(id) {
    return global.document.getElementById(id)
  }

  function setText(element, value) {
    element.textContent = value
  }

  function formatBytes(bytes) {
    var value = Number(bytes) || 0
    if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(2) + ' MiB'
    if (value >= 1024) return (value / 1024).toFixed(1) + ' KiB'
    return value + ' B'
  }

  function errorText(error) {
    if (!error) return ''
    return String(error.message || error.name || error).slice(0, 300)
  }

  function setStatus(message) {
    setText(elements.runStatus, message)
  }

  function updateButtons() {
    elements.start.disabled = state.running || !elements.modFile.files[0]
    elements.stop.disabled = !state.running
  }

  function updateMetrics() {
    var counts = { copied: 0, decrypted: 0, skipped: 0 }
    state.records.forEach(function (record) {
      if (record.action === '解密') counts.decrypted++
      else if (record.action === '跳过') counts.skipped++
      else counts.copied++
    })
    setText(elements.metricTotal, String(state.records.length))
    setText(elements.metricDecrypted, String(counts.decrypted))
    setText(elements.metricCopied, String(counts.copied))
    setText(elements.metricSkipped, String(counts.skipped))
    setText(elements.metricOutput, formatBytes(state.outputBlob ? state.outputBlob.size : 0))
  }

  function appendRecord(record) {
    var row = global.document.createElement('tr')
    row.className = record.failed ? 'row-warning' : record.action === '跳过' ? 'row-skipped' : 'row-pass'
    var pathCell = global.document.createElement('td')
    pathCell.className = 'resource-path'
    setText(pathCell, record.path)
    var sizeCell = global.document.createElement('td')
    setText(sizeCell, formatBytes(record.inputBytes))
    var actionCell = global.document.createElement('td')
    var actionPrimary = global.document.createElement('span')
    actionPrimary.className = 'cell-primary'
    setText(actionPrimary, record.action)
    actionCell.appendChild(actionPrimary)
    var statusCell = global.document.createElement('td')
    var statusPrimary = global.document.createElement('span')
    statusPrimary.className = 'cell-primary'
    setText(statusPrimary, record.status)
    statusCell.appendChild(statusPrimary)
    if (record.detail) {
      var statusDetail = global.document.createElement('span')
      statusDetail.className = 'cell-detail'
      setText(statusDetail, record.detail)
      statusCell.appendChild(statusDetail)
    }
    row.appendChild(pathCell)
    row.appendChild(sizeCell)
    row.appendChild(actionCell)
    row.appendChild(statusCell)
    elements.resultsBody.appendChild(row)
  }

  function clearResults() {
    state.records = []
    elements.resultsBody.textContent = ''
  }

  async function decryptAndRepack() {
    var file = elements.modFile.files[0]
    if (!file || state.running) return
    state.running = true
    state.stopRequested = false
    state.outputBlob = null
    state.outputName = ''
    elements.download.hidden = true
    if (elements.download.href) URL.revokeObjectURL(elements.download.href)
    elements.download.removeAttribute('href')
    clearResults()
    updateButtons()
    updateMetrics()
    setStatus('正在解析 ASAR')
    setText(elements.runProgress, '0 / 0')
    elements.progress.value = 0

    var archive
    try {
      archive = await DCWeb.AsarArchive.open(file)
      if (!archive.has('.env')) throw new Error('未找到 .env 文件，模组未加密或格式不对')
      var env = parseEnv(await archive.readText('.env'))
      var pem = deobfuscateKey(env.PRIVATE_KEY_B64)
      if (!pem) throw new Error('私钥还原失败：.env 缺少 PRIVATE_KEY_B64')
      var privateKey = parsePemPrivateKey(pem)
      var paths = archive.list().sort()
      var outputEntries = []
      var decryptedCount = 0
      var copiedCount = 0
      for (var index = 0; index < paths.length; index++) {
        if (state.stopRequested) break
        var path = paths[index]
        var entry = archive.getEntryByPath(path)
        if (entry && entry.unpacked) {
          state.records.push({ action: '跳过', failed: false, inputBytes: 0, path: path, status: 'unpacked 条目', detail: '无法在不含 .asar.unpacked 目录时重打包' })
          appendRecord(state.records[state.records.length - 1])
          setText(elements.runProgress, String(index + 1) + ' / ' + paths.length)
          elements.progress.value = paths.length ? (index + 1) / paths.length : 0
          updateMetrics()
          continue
        }
        var blob = archive.getBlobByPath(path)
        var bytes = new Uint8Array(await blob.arrayBuffer())
        var fileName = path.split('/').pop()
        var record = { action: '原样复制', failed: false, inputBytes: bytes.length, path: path, status: '已复制' }
        var data = bytes
        if (shouldDecrypt(fileName, env) && hasSignature(bytes)) {
          var decrypted = decryptDcEncV1(bytes, privateKey)
          if (decrypted) {
            record.action = '解密'
            record.status = '已解密'
            record.detail = formatBytes(bytes.length) + ' → ' + formatBytes(decrypted.length)
            data = decrypted
            decryptedCount++
          } else {
            record.failed = true
            record.status = '解密失败'
            record.detail = '签名或密钥不匹配，已原样保留'
          }
        } else {
          copiedCount++
        }
        state.records.push(record)
        appendRecord(record)
        outputEntries.push({ data: data, path: path })
        setText(elements.runProgress, String(index + 1) + ' / ' + paths.length)
        elements.progress.value = paths.length ? (index + 1) / paths.length : 0
        updateMetrics()
        if (index % 20 === 0) {
          await new Promise(function (resolve) { setTimeout(resolve, 0) })
        }
      }
      if (state.stopRequested) {
        setStatus('已停止：' + decryptedCount + ' 个解密，' + copiedCount + ' 个复制')
        return
      }
      setStatus('正在重新打包 ASAR')
      var packed = repackAsar(outputEntries)
      state.outputBlob = packed.blob
      state.outputName = file.name.replace(/\.asar$/i, '') + '.decrypted.asar'
      elements.download.href = URL.createObjectURL(packed.blob)
      elements.download.download = state.outputName
      elements.download.hidden = false
      setStatus('完成：' + decryptedCount + ' 个解密，' + copiedCount + ' 个原样复制' + (paths.length - decryptedCount - copiedCount ? '，' + (paths.length - decryptedCount - copiedCount) + ' 个跳过' : ''))
      updateMetrics()
    } catch (error) {
      setStatus('处理失败：' + errorText(error))
    } finally {
      state.running = false
      updateButtons()
    }
  }

  function stopDecrypt() {
    state.stopRequested = true
    setStatus('正在停止…')
  }

  function bindElements() {
    elements = {
      download: byId('download-result'),
      environment: byId('environment'),
      metricCopied: byId('metric-copied'),
      metricDecrypted: byId('metric-decrypted'),
      metricOutput: byId('metric-output'),
      metricSkipped: byId('metric-skipped'),
      metricTotal: byId('metric-total'),
      modFile: byId('mod-file'),
      progress: byId('progress'),
      releaseState: byId('release-state'),
      resultsBody: byId('results-body'),
      runProgress: byId('run-progress'),
      runStatus: byId('run-status'),
      start: byId('start-decrypt'),
      stop: byId('stop-decrypt'),
    }
  }

  global.document.addEventListener('DOMContentLoaded', function () {
    bindElements()
    setText(elements.environment, navigator.userAgent)
    elements.modFile.addEventListener('change', function () {
      updateButtons()
      if (elements.modFile.files[0]) setStatus('已选择加密模组')
    })
    elements.start.addEventListener('click', decryptAndRepack)
    elements.stop.addEventListener('click', stopDecrypt)
    global.addEventListener('pagehide', function () {
      state.stopRequested = true
    })
  })
})(window)
