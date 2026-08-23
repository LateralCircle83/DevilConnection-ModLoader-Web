;(function (global) {
  'use strict'

  var DCWeb = global.DCWeb
  var PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  var DECODE_TIMEOUT_MS = 20000
  var CRC_CHECK_MAX_CHUNK_BYTES = 1024 * 1024
  var PREVIEW_MAX_DIMENSION = 1280
  var DECODE_RELEASE_DELAY_MS = 120
  var REGISTER_TAG = /\[register_apng\b([^\]]*)\]/g
  var ATTRIBUTE_PATTERN = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))/g

  var elements = {}
  var state = {
    activeDecodeCancel: null,
    exportReport: null,
    records: [],
    running: false,
    stopRequested: false,
    vfs: null,
  }

  function byId(id) {
    return document.getElementById(id)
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

  function delay(milliseconds) {
    return new Promise(function (resolve) { setTimeout(resolve, milliseconds) })
  }

  function setStatus(message) {
    setText(elements.runStatus, message)
  }

  function readRange(blob, start, length) {
    return blob.slice(start, start + length).arrayBuffer()
  }

  function bytesToType(bytes) {
    var chars = []
    for (var index = 0; index < bytes.length; index++) chars.push(String.fromCharCode(bytes[index]))
    return chars.join('')
  }

  var CRC_TABLE = (function () {
    var table = new Uint32Array(256)
    for (var index = 0; index < 256; index++) {
      var value = index
      for (var bit = 0; bit < 8; bit++) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
      }
      table[index] = value
    }
    return table
  })()

  function crc32(bytes, start, length) {
    var crc = -1
    for (var index = start, end = start + length; index < end; index++) {
      crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[index]) & 0xff]
    }
    return (crc ^ -1) >>> 0
  }

  async function readChunkFields(blob, chunk) {
    var data = new DataView(await readRange(blob, chunk.dataOffset, chunk.length))
    if (chunk.type === 'IHDR') {
      chunk.width = data.getUint32(0, false)
      chunk.height = data.getUint32(4, false)
      chunk.bitDepth = data.getUint8(8)
      chunk.colorType = data.getUint8(9)
      return
    }
    if (chunk.type === 'acTL') {
      chunk.frameCount = data.getUint32(0, false)
      chunk.plays = data.getUint32(4, false)
      return
    }
    if (chunk.type === 'fcTL') {
      chunk.sequence = data.getUint32(0, false)
      chunk.frameWidth = data.getUint32(4, false)
      chunk.frameHeight = data.getUint32(8, false)
      chunk.delayN = data.getUint16(20, false)
      chunk.delayD = data.getUint16(22, false)
      chunk.disposeOp = data.getUint8(24)
      chunk.blendOp = data.getUint8(25)
    }
  }

  async function walkPngChunks(blob) {
    var parsed = {
      acTL: null,
      crcChecked: 0,
      crcMismatches: 0,
      fdatCount: 0,
      fcTLs: [],
      idatCount: 0,
      ihdr: null,
      iend: false,
      signatureOk: false,
      truncated: false,
    }
    if (blob.size < 8) return parsed

    var signature = new Uint8Array(await readRange(blob, 0, 8))
    parsed.signatureOk = PNG_SIGNATURE.every(function (value, index) { return value === signature[index] })
    var offset = 8

    while (offset + 8 <= blob.size) {
      var header = new DataView(await readRange(blob, offset, 8))
      var length = header.getUint32(0, false)
      if (offset + 12 + length > blob.size) {
        parsed.truncated = true
        break
      }
      var typeBytes = new Uint8Array(await readRange(blob, offset + 4, 4))
      var chunk = { dataOffset: offset + 8, length: length, type: bytesToType(typeBytes) }
      await readChunkFields(blob, chunk)

      if (chunk.type === 'IHDR') parsed.ihdr = chunk
      if (chunk.type === 'acTL') parsed.acTL = chunk
      if (chunk.type === 'fcTL') parsed.fcTLs.push(chunk)
      if (chunk.type === 'IDAT') parsed.idatCount++
      if (chunk.type === 'fdAT') parsed.fdatCount++
      if (chunk.type === 'IEND') parsed.iend = true

      if (length <= CRC_CHECK_MAX_CHUNK_BYTES && length > 0) {
        var payload = new Uint8Array(await readRange(blob, offset + 4, length + 8))
        var storedCrc = new DataView(payload.buffer).getUint32(length + 4, false)
        if (crc32(payload, 0, length + 4) !== storedCrc) parsed.crcMismatches++
        parsed.crcChecked++
      }

      if (chunk.type === 'IEND') break
      offset += 12 + length
    }
    return parsed
  }

  function normalizeDelay(fcTL) {
    var denominator = fcTL.delayD === 0 ? 100 : fcTL.delayD
    var delay = fcTL.delayN / denominator
    return delay <= 0.01 ? 0.1 : delay
  }

  function classify(parsed) {
    if (!parsed.signatureOk) return { kind: 'invalid', message: 'PNG 签名无效', status: 'failed' }
    if (!parsed.ihdr) return { kind: 'invalid', message: '缺少 IHDR 块', status: 'failed' }
    if (parsed.truncated) return { kind: 'invalid', message: '文件在块边界处截断', status: 'failed' }
    if (!parsed.iend) return { kind: 'invalid', message: '缺少 IEND 结束块', status: 'failed' }
    if (!parsed.acTL) return { kind: 'static', message: '静态 PNG（无 acTL 动画控制块）', status: 'static' }

    var problems = []
    if (parsed.acTL.frameCount === 0) problems.push('acTL 声明 0 帧')
    if (parsed.fcTLs.length !== parsed.acTL.frameCount) {
      problems.push('fcTL ' + parsed.fcTLs.length + ' 个 != acTL ' + parsed.acTL.frameCount + ' 帧')
    }
    if (parsed.idatCount + parsed.fdatCount === 0) problems.push('缺少 IDAT/fdAT 图像数据')
    if (parsed.acTL.frameCount > 1 && parsed.fdatCount === 0) problems.push('多帧动画缺少 fdAT 帧数据')
    if (parsed.crcMismatches) problems.push('CRC 校验失败 ' + parsed.crcMismatches + ' 处')

    return {
      kind: 'apng',
      message: problems.length ? problems.join('；') : '',
      status: problems.length ? 'warning' : 'ok',
    }
  }

  function parseAttributes(source) {
    var attributes = {}
    var match
    ATTRIBUTE_PATTERN.lastIndex = 0
    while ((match = ATTRIBUTE_PATTERN.exec(source))) {
      attributes[match[1].toLowerCase()] = match[2] !== undefined ? match[2] : (match[3] !== undefined ? match[3] : match[4])
    }
    return attributes
  }

  async function collectExpectedApng(vfs) {
    var expected = new Map()
    var scenarioPaths = vfs.list('.ks')
    for (var index = 0; index < scenarioPaths.length; index++) {
      var text
      try {
        text = await vfs.readText(scenarioPaths[index])
      } catch (error) {
        continue
      }
      var tag
      REGISTER_TAG.lastIndex = 0
      while ((tag = REGISTER_TAG.exec(text))) {
        var attributes = parseAttributes(tag[1])
        if (!attributes.storage || !attributes.name) continue
        var folder = attributes.folder || 'fgimage'
        var path = DCWeb.ResourcePath.normalize('data/' + folder + '/' + attributes.storage)
        if (!path) continue
        var key = path.toLowerCase()
        var entry = expected.get(key)
        if (!entry) {
          entry = { names: [], path: path }
          expected.set(key, entry)
        }
        if (entry.names.indexOf(attributes.name) === -1) entry.names.push(attributes.name)
      }
    }
    return expected
  }

  function resetProbeCanvas() {
    var canvas = elements.canvas
    canvas.width = 0
    canvas.height = 0
    var context = canvas.getContext('2d')
    context.clearRect(0, 0, canvas.width, canvas.height)
  }

  function drawPreview(bitmap) {
    var canvas = elements.canvas
    var ratio = Math.min(1, PREVIEW_MAX_DIMENSION / bitmap.width, PREVIEW_MAX_DIMENSION / bitmap.height)
    canvas.width = Math.max(1, Math.round(bitmap.width * ratio))
    canvas.height = Math.max(1, Math.round(bitmap.height * ratio))
    var context = canvas.getContext('2d')
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.imageSmoothingEnabled = true
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  }

  function probeDecode(blob) {
    return new Promise(function (resolve) {
      if (typeof global.createImageBitmap !== 'function') {
        resolve({ ok: false, message: 'createImageBitmap 不可用' })
        return
      }
      var startedAt = performance.now()
      var settled = false
      state.activeDecodeCancel = function (message) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ elapsedMs: Math.round(performance.now() - startedAt), message: message || '已停止', ok: false })
      }
      var timer = setTimeout(function () {
        if (settled) return
        settled = true
        state.activeDecodeCancel = null
        resolve({ elapsedMs: Math.round(performance.now() - startedAt), message: '解码超时', ok: false })
      }, DECODE_TIMEOUT_MS)
      global.createImageBitmap(blob).then(function (bitmap) {
        if (settled) {
          bitmap.close()
          return
        }
        settled = true
        clearTimeout(timer)
        state.activeDecodeCancel = null
        var result = {
          elapsedMs: Math.round(performance.now() - startedAt),
          height: bitmap.height,
          ok: true,
          width: bitmap.width,
        }
        drawPreview(bitmap)
        bitmap.close()
        resolve(result)
      }).catch(function (error) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        state.activeDecodeCancel = null
        resolve({ elapsedMs: Math.round(performance.now() - startedAt), message: errorText(error), ok: false })
      })
    })
  }

  function renderCell(cell, stateName, primary, detail) {
    cell.className = stateName ? 'state-' + stateName : ''
    cell.replaceChildren()
    var strong = document.createElement('span')
    strong.className = 'cell-primary'
    strong.textContent = primary
    cell.appendChild(strong)
    if (detail) {
      var small = document.createElement('span')
      small.className = 'cell-detail'
      small.textContent = detail
      cell.appendChild(small)
    }
  }

  function createRecordRow(record) {
    var row = document.createElement('tr')
    var pathCell = document.createElement('td')
    pathCell.className = 'resource-path'
    pathCell.textContent = record.path
    var layerCell = document.createElement('td')
    layerCell.textContent = record.layerId
    var sizeCell = document.createElement('td')
    sizeCell.textContent = formatBytes(record.size)
    var expectedCell = document.createElement('td')
    var typeCell = document.createElement('td')
    var stateCell = document.createElement('td')
    renderCell(expectedCell, '', '待扫描', '')
    renderCell(typeCell, '', '待扫描', '')
    renderCell(stateCell, '', '待扫描', '')
    ;[pathCell, layerCell, sizeCell, expectedCell, typeCell, stateCell].forEach(function (cell) { row.appendChild(cell) })
    elements.resultsBody.appendChild(row)
    record.cells = { expected: expectedCell, state: stateCell, type: typeCell }
    record.row = row
  }

  function typeDetail(record) {
    var dimensions = record.width && record.height ? record.width + 'x' + record.height : ''
    if (record.kind === 'apng') {
      var frames = record.frameCount ? record.frameCount + ' 帧' : ''
      var duration = record.durationMs ? formatDuration(record.durationMs) : ''
      return [dimensions, frames, duration].filter(Boolean).join(' / ')
    }
    return dimensions || ''
  }

  function formatDuration(milliseconds) {
    if (milliseconds < 1000) return Math.round(milliseconds) + ' ms'
    return (milliseconds / 1000).toFixed(2) + ' s'
  }

  function stateDetail(record) {
    var parts = []
    if (record.message) parts.push(record.message)
    if (record.decode) {
      if (record.decode.ok) parts.push('首帧解码 ' + record.decode.width + 'x' + record.decode.height + ' / ' + record.decode.elapsedMs + ' ms')
      else parts.push('解码失败：' + (record.decode.message || '') + ' / ' + record.decode.elapsedMs + ' ms')
    }
    if (record.kind === 'static') parts.push('play_apng 不会渲染静态 PNG')
    if (record.size > 0 && record.crcSkipped) parts.push('大块 CRC 未校验')
    return parts.filter(Boolean).join(' / ')
  }

  function updateSummary() {
    var apng = state.records.filter(function (record) { return record.kind === 'apng' }).length
    var staticCount = state.records.filter(function (record) { return record.kind === 'static' }).length
    var anomaly = state.records.filter(function (record) {
      return record.status === 'failed' || record.status === 'warning' || record.status === 'skipped'
    }).length
    var mismatch = state.records.filter(function (record) {
      return record.expected && (record.kind === 'static' || record.kind === 'invalid' || record.missing)
    }).length
    var finished = state.records.filter(function (record) { return record.status }).length
    var decoded = state.records.filter(function (record) { return record.decode }).length
    setText(elements.metricTotal, state.records.length)
    setText(elements.metricApng, apng)
    setText(elements.metricStatic, staticCount)
    setText(elements.metricMismatch, mismatch)
    setText(elements.metricFailed, Math.max(0, anomaly - mismatch))
    setText(elements.runProgress, finished + ' / ' + state.records.length)
    setText(elements.releaseState, '解码探针：' + decoded)
    elements.progress.max = Math.max(1, state.records.length)
    elements.progress.value = finished
  }

  function updateCurrent(record, stage) {
    setText(elements.currentPath, record ? record.path : '尚未开始')
    setText(elements.currentLayer, record ? record.layerId : '-')
    setText(elements.currentSize, record ? formatBytes(record.size) : '-')
    setText(elements.currentStage, stage || '-')
  }

  function applyClassification(record, parsed, classification) {
    record.crcChecked = parsed.crcChecked
    record.crcMismatches = parsed.crcMismatches
    record.kind = classification.kind
    record.message = classification.message
    record.status = classification.status
    if (parsed.ihdr) {
      record.bitDepth = parsed.ihdr.bitDepth
      record.colorType = parsed.ihdr.colorType
      record.height = parsed.ihdr.height
      record.width = parsed.ihdr.width
    }
    if (parsed.acTL) {
      record.frameCount = parsed.acTL.frameCount
      record.iterations = parsed.acTL.plays
      record.durationMs = Math.round(parsed.fcTLs.reduce(function (total, fcTL) {
        return total + normalizeDelay(fcTL) * 1000
      }, 0))
    }
  }

  function applyExpectedOverride(record) {
    if (!record.expected) return
    var names = record.expectedNames.join('、')
    if (record.missing) {
      record.status = 'warning'
      record.message = '游戏注册为 APNG（' + names + '），最终视图缺少该文件'
      return
    }
    if (record.kind === 'static') {
      record.status = 'warning'
      record.message = '游戏注册为 APNG（' + names + '），实际为静态 PNG'
      return
    }
    if (record.kind === 'invalid') {
      record.message = '游戏注册为 APNG（' + names + '），' + record.message
    }
  }

  async function scanRecord(record) {
    record.row.className = 'row-running'
    updateCurrent(record, '读取块结构')
    renderCell(record.cells.type, '', '扫描中', '')
    renderCell(record.cells.state, '', '扫描中', '')
    renderCell(record.cells.expected, '', '扫描中', '')

    if (record.missing) {
      applyExpectedOverride(record)
      renderCell(record.cells.expected, 'warning', 'APNG', namesDetail(record))
      renderCell(record.cells.type, '', '缺失', '')
      renderCell(record.cells.state, 'warning', '预期缺失', record.message)
      record.row.className = 'row-warning'
      updateSummary()
      return
    }

    var resolved = state.vfs.resolve(record.path)
    var entry = null
    try {
      entry = resolved.source.getEntryByPath(resolved.path)
    } catch (error) {}
    if (entry && entry.unpacked) {
      record.status = 'skipped'
      record.message = 'ASAR unpacked 条目在浏览器模式下不可用'
      renderCell(record.cells.type, '', '跳过', '')
      renderCell(record.cells.state, 'skipped', '跳过', record.message)
      renderCell(record.cells.expected, '', record.expected ? 'APNG' : '-', namesDetail(record))
      record.row.className = 'row-skipped'
      updateSummary()
      return
    }

    var blob = state.vfs.getBlob(record.path)
    if (!blob) {
      record.status = 'failed'
      record.message = '最终资源视图中无法读取该文件'
      renderCell(record.cells.type, '', '不可读', '')
      renderCell(record.cells.state, 'failed', '失败', record.message)
      renderCell(record.cells.expected, '', record.expected ? 'APNG' : '-', namesDetail(record))
      record.row.className = 'row-failed'
      updateSummary()
      return
    }

    var parsed
    try {
      parsed = await walkPngChunks(blob)
    } catch (error) {
      record.status = 'failed'
      record.message = '块解析失败：' + errorText(error)
      renderCell(record.cells.type, '', '解析失败', '')
      renderCell(record.cells.state, 'failed', '失败', record.message)
      renderCell(record.cells.expected, '', record.expected ? 'APNG' : '-', namesDetail(record))
      record.row.className = 'row-failed'
      updateSummary()
      return
    }

    updateCurrent(record, '校验块结构')
    var classification = classify(parsed)
    applyClassification(record, parsed, classification)
    applyExpectedOverride(record)
    record.crcSkipped = record.size > CRC_CHECK_MAX_CHUNK_BYTES && parsed.crcChecked === 0

    if (record.kind === 'apng' || record.status === 'failed') {
      updateCurrent(record, '解码首帧')
      record.decode = await probeDecode(blob)
      if (record.decode.ok && record.status === 'failed') {
        record.status = 'warning'
        record.message = '结构异常但浏览器可解码'
      }
    }

    var typeName = { apng: 'APNG 动画', static: '静态 PNG', invalid: '无效 PNG' }[record.kind] || '未知'
    var stateName = record.status === 'ok' ? 'pass' : record.status
    var stateLabel = { ok: '通过', warning: '警告', failed: '失败', static: '静态', skipped: '跳过' }[record.status] || record.status
    var expectedState = record.expected ? (record.status === 'ok' ? 'pass' : (record.status === 'failed' ? 'failed' : 'warning')) : ''
    renderCell(record.cells.expected, expectedState, record.expected ? 'APNG' : '-', namesDetail(record))
    renderCell(record.cells.type, '', typeName, typeDetail(record))
    renderCell(record.cells.state, stateName, stateLabel, stateDetail(record))
    record.row.className = record.status === 'ok' ? 'row-pass' : 'row-' + record.status
    updateSummary()
  }

  function namesDetail(record) {
    return record.expectedNames.length ? record.expectedNames.join('、') : ''
  }

  function buildRecords(vfs, expected) {
    var records = vfs.list('.png').map(function (path) {
      var resolved = vfs.resolve(path)
      var size = 0
      try {
        var entry = resolved.source.getEntryByPath(resolved.path)
        size = entry ? entry.size : 0
      } catch (error) {}
      var expectedEntry = expected.get(path.toLowerCase())
      return {
        bitDepth: 0,
        cells: null,
        colorType: 0,
        crcChecked: 0,
        crcMismatches: 0,
        crcSkipped: false,
        decode: null,
        durationMs: 0,
        expected: Boolean(expectedEntry),
        expectedNames: expectedEntry ? expectedEntry.names.slice() : [],
        frameCount: 0,
        height: 0,
        iterations: 0,
        kind: '',
        layerId: resolved.layerId,
        message: '',
        missing: false,
        path: path,
        row: null,
        size: size,
        status: '',
        width: 0,
      }
    })
    expected.forEach(function (entry, key) {
      if (!/\.png$/i.test(key) || records.some(function (record) { return record.path.toLowerCase() === key })) return
      records.push({
        bitDepth: 0,
        cells: null,
        colorType: 0,
        crcChecked: 0,
        crcMismatches: 0,
        crcSkipped: false,
        decode: null,
        durationMs: 0,
        expected: true,
        expectedNames: entry.names.slice(),
        frameCount: 0,
        height: 0,
        iterations: 0,
        kind: 'missing',
        layerId: '',
        message: '',
        missing: true,
        path: entry.path,
        row: null,
        size: 0,
        status: '',
        width: 0,
      })
    })
    return records.sort(function (left, right) {
      return left.path.localeCompare(right.path)
    })
  }

  function mismatchPriority(record) {
    var expectedBad = record.expected && (record.kind === 'static' || record.kind === 'invalid' || record.missing)
    if (expectedBad) return 0
    if (record.expected) return 1
    if (record.status === 'failed') return 2
    if (record.status === 'warning') return 3
    if (record.kind === 'apng') return 4
    return 5
  }

  function sortAndReorderRows() {
    state.records.sort(function (left, right) {
      var priority = mismatchPriority(left) - mismatchPriority(right)
      if (priority) return priority
      return left.path.localeCompare(right.path)
    })
    state.records.forEach(function (record) {
      elements.resultsBody.appendChild(record.row)
    })
  }

  async function prepareVfs() {
    var coreFile = elements.coreFile.files[0]
    if (!coreFile) throw new Error('请选择游戏本体 app.asar')
    setStatus('正在读取 ASAR 索引')
    var core = await DCWeb.AsarArchive.open(coreFile)
    var layers = [{ id: 'base-game', kind: 'base', source: core }]
    var modFiles = Array.from(elements.modFiles.files || [])
    for (var index = 0; index < modFiles.length; index++) {
      layers.push({ id: 'mod-' + (index + 1), kind: 'mod', source: await DCWeb.AsarArchive.open(modFiles[index]) })
    }
    return new DCWeb.LayeredVfs(layers)
  }

  function reportForExport(status) {
    return {
      decoderAvailable: typeof global.createImageBitmap === 'function',
      generatedAt: new Date().toISOString(),
      records: state.records.map(function (record) {
        return {
          bitDepth: record.bitDepth,
          colorType: record.colorType,
          crcChecked: record.crcChecked,
          crcMismatches: record.crcMismatches,
          crcSkipped: record.crcSkipped,
          decode: record.decode,
          durationMs: record.durationMs,
          expected: record.expected,
          expectedNames: record.expectedNames,
          frameCount: record.frameCount,
          height: record.height,
          iterations: record.iterations,
          kind: record.kind,
          layerId: record.layerId,
          message: record.message,
          missing: record.missing,
          path: record.path,
          size: record.size,
          status: record.status || 'not-tested',
          width: record.width,
        }
      }),
      status: status,
      userAgent: navigator.userAgent,
    }
  }

  async function compressDeflate(bytes) {
    if (typeof global.CompressionStream !== 'function') throw new Error('自检需要 CompressionStream 支持')
    var stream = new Blob([bytes]).stream().pipeThrough(new global.CompressionStream('deflate'))
    return new Uint8Array(await new global.Response(stream).arrayBuffer())
  }

  function buildChunk(type, data) {
    var bytes = new Uint8Array(8 + data.length + 4)
    var view = new DataView(bytes.buffer)
    view.setUint32(0, data.length, false)
    for (var index = 0; index < 4; index++) bytes[4 + index] = type.charCodeAt(index)
    bytes.set(data, 8)
    view.setUint32(8 + data.length, crc32(bytes, 4, 4 + data.length), false)
    return bytes
  }

  function buildPngResource(path, chunks) {
    var head = new Uint8Array(8)
    PNG_SIGNATURE.forEach(function (value, index) { head[index] = value })
    var size = chunks.reduce(function (total, chunk) { return total + chunk.length }, 0)
    var bytes = new Uint8Array(head.length + size)
    bytes.set(head, 0)
    var offset = head.length
    chunks.forEach(function (chunk) {
      bytes.set(chunk, offset)
      offset += chunk.length
    })
    return { bytes: bytes, path: path }
  }

  function dword(value) {
    return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
  }

  function word(value) {
    return [(value >>> 8) & 0xff, value & 0xff]
  }

  function ihdrData(width, height) {
    return new Uint8Array(dword(width).concat(dword(height), [8, 6, 0, 0, 0]))
  }

  function fcTLData(sequence, delayN) {
    return new Uint8Array(
      dword(sequence).concat(dword(1), dword(1), dword(0), dword(0), word(delayN), word(100), [0, 0]),
    )
  }

  async function buildSelfTestFixtures() {
    var red = await compressDeflate(new Uint8Array([0, 255, 0, 0, 255]))
    var blue = await compressDeflate(new Uint8Array([0, 0, 0, 255, 255]))
    var green = await compressDeflate(new Uint8Array([0, 0, 255, 0, 255]))
    var fdat = new Uint8Array(4 + blue.length)
    fdat.set(dword(0), 0)
    fdat.set(blue, 4)

    return [
      buildPngResource('data/image/selftest-animated.png', [
        buildChunk('IHDR', ihdrData(1, 1)),
        buildChunk('acTL', new Uint8Array(dword(2).concat(dword(0)))),
        buildChunk('fcTL', fcTLData(0, 10)),
        buildChunk('IDAT', red),
        buildChunk('fcTL', fcTLData(1, 20)),
        buildChunk('fdAT', fdat),
        buildChunk('IEND', new Uint8Array(0)),
      ]),
      buildPngResource('data/image/selftest-static.png', [
        buildChunk('IHDR', ihdrData(1, 1)),
        buildChunk('IDAT', green),
        buildChunk('IEND', new Uint8Array(0)),
      ]),
      { bytes: new Uint8Array([0x4e, 0x4f, 0x54, 0x41, 0x50, 0x4e, 0x47, 0x21, 0, 1, 2]), path: 'data/image/selftest-invalid.png' },
    ]
  }

  function buildSelfTestAsar(resources) {
    var root = { files: {} }
    var offset = 0
    resources.forEach(function (resource) {
      var parts = resource.path.split('/')
      var branch = root
      parts.forEach(function (part, index) {
        if (index === parts.length - 1) {
          branch.files[part] = { offset: String(offset), size: resource.bytes.byteLength }
          offset += resource.bytes.byteLength
          return
        }
        if (!branch.files[part]) branch.files[part] = { files: {} }
        branch = branch.files[part]
      })
    })

    var json = new TextEncoder().encode(JSON.stringify(root))
    var alignedJsonSize = json.byteLength + ((4 - (json.byteLength % 4)) % 4)
    var dataOffset = 16 + alignedJsonSize
    var header = new Uint8Array(dataOffset)
    var view = new DataView(header.buffer)
    view.setUint32(0, 4, true)
    view.setUint32(4, dataOffset - 8, true)
    view.setUint32(8, dataOffset - 12, true)
    view.setUint32(12, json.byteLength, true)
    header.set(json, 16)
    return new File(
      [header].concat(resources.map(function (resource) { return resource.bytes })),
      'apng-compatibility-selftest.asar',
      { type: 'application/octet-stream' },
    )
  }

  async function runSelfTestIfRequested() {
    if (!new URLSearchParams(global.location.search).has('selftest')) return
    setStatus('正在准备内存自检')
    try {
      var fixtures = await buildSelfTestFixtures()
      var transfer = new DataTransfer()
      transfer.items.add(buildSelfTestAsar(fixtures))
      elements.coreFile.files = transfer.files
      elements.coreFile.dispatchEvent(new Event('change', { bubbles: true }))
      await runScan()
    } catch (error) {
      setStatus('自检失败：' + errorText(error))
    }
  }

  async function runScan() {
    if (state.running) return
    state.running = true
    state.stopRequested = false
    state.exportReport = null
    elements.start.disabled = true
    elements.stop.disabled = false
    elements.export.disabled = true
    elements.resultsBody.replaceChildren()
    resetProbeCanvas()
    updateCurrent(null, '-')

    try {
      state.vfs = await prepareVfs()
      var expected = await collectExpectedApng(state.vfs)
      state.records = buildRecords(state.vfs, expected)
      if (!state.records.length) throw new Error('最终资源视图中没有 PNG 文件')
      state.records.forEach(createRecordRow)
      updateSummary()
      setStatus('正在扫描')

      for (var index = 0; index < state.records.length; index++) {
        if (state.stopRequested) break
        await scanRecord(state.records[index])
        if (!state.stopRequested && index + 1 < state.records.length) await delay(DECODE_RELEASE_DELAY_MS)
      }

      sortAndReorderRows()
      var runState = state.stopRequested ? 'stopped' : 'complete'
      setStatus(state.stopRequested ? '扫描已停止' : '扫描完成')
      state.exportReport = reportForExport(runState)
      elements.export.disabled = false
    } catch (error) {
      setStatus('扫描失败：' + errorText(error))
      state.exportReport = reportForExport('error')
      elements.export.disabled = state.records.length === 0
    } finally {
      state.running = false
      state.activeDecodeCancel = null
      elements.stop.disabled = true
      elements.start.disabled = !elements.coreFile.files[0]
    }
  }

  function stopScan() {
    if (!state.running) return
    state.stopRequested = true
    setStatus('正在停止')
    if (state.activeDecodeCancel) state.activeDecodeCancel('用户停止扫描')
  }

  function exportResults() {
    if (!state.exportReport) return
    var blob = new Blob([JSON.stringify(state.exportReport, null, 2)], { type: 'application/json;charset=utf-8' })
    var url = URL.createObjectURL(blob)
    var link = document.createElement('a')
    link.href = url
    link.download = 'dc-apng-compatibility-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json'
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(function () { URL.revokeObjectURL(url) }, 0)
  }

  function bindElements() {
    elements = {
      canvas: byId('probe-canvas'),
      coreFile: byId('core-file'),
      currentLayer: byId('current-layer'),
      currentPath: byId('current-path'),
      currentSize: byId('current-size'),
      currentStage: byId('current-stage'),
      environment: byId('environment'),
      export: byId('export-results'),
      metricApng: byId('metric-apng'),
      metricFailed: byId('metric-failed'),
      metricMismatch: byId('metric-mismatch'),
      metricStatic: byId('metric-static'),
      metricTotal: byId('metric-total'),
      modFiles: byId('mod-files'),
      progress: byId('progress'),
      releaseState: byId('release-state'),
      resultsBody: byId('results-body'),
      runProgress: byId('run-progress'),
      runStatus: byId('run-status'),
      start: byId('start-scan'),
      stop: byId('stop-scan'),
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    bindElements()
    setText(elements.environment, navigator.userAgent)
    elements.coreFile.addEventListener('change', function () {
      elements.start.disabled = state.running || !elements.coreFile.files[0]
      if (elements.coreFile.files[0]) setStatus('已选择游戏本体')
    })
    elements.start.addEventListener('click', runScan)
    elements.stop.addEventListener('click', stopScan)
    elements.export.addEventListener('click', exportResults)
    global.addEventListener('pagehide', function () {
      state.stopRequested = true
      if (state.activeDecodeCancel) state.activeDecodeCancel('页面退出')
      resetProbeCanvas()
    })
    runSelfTestIfRequested()
  })
})(window)
