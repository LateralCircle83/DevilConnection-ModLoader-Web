;(function (global) {
  'use strict'

  var DCWeb = global.DCWeb
  var BUCKET_LIMITS = { error: 30, warn: 30, info: 30 }
  var BUCKET_ORDER = ['error', 'warn', 'info']
  var MAX_MESSAGE_LENGTH = 2400
  var MAX_ITEMS = 16
  var MAX_DEPTH = 4
  var ERROR_STACK_FRAMES = 1
  var TOP_BUDGET = { head: 200, tail: 40 }
  var NESTED_BUDGET = { head: 32, tail: 16 }
  var TYPED_ARRAY_TAGS = {
    '[object BigInt64Array]': 'BigInt64Array',
    '[object BigUint64Array]': 'BigUint64Array',
    '[object Float32Array]': 'Float32Array',
    '[object Float64Array]': 'Float64Array',
    '[object Int8Array]': 'Int8Array',
    '[object Int16Array]': 'Int16Array',
    '[object Int32Array]': 'Int32Array',
    '[object Uint8Array]': 'Uint8Array',
    '[object Uint8ClampedArray]': 'Uint8ClampedArray',
    '[object Uint16Array]': 'Uint16Array',
    '[object Uint32Array]': 'Uint32Array',
  }
  var monitors = new WeakMap()

  function clipped(value, limit) {
    var text = String(value || '')
    return text.length > limit ? text.slice(0, limit) + '\u2026' : text
  }

  // Bounded string formatter: keep the head and the tail, abbreviate the
  // middle. The head carries the message subject and the tail usually carries
  // the most diagnostic part (file names, line numbers, object keys), so a
  // plain head-only truncation would strip exactly the useful content.
  function budgetText(text, budget) {
    var value = String(text === undefined || text === null ? '' : text)
    if (value.length <= budget.head + budget.tail) return value
    return value.slice(0, budget.head) + '\u2026' + value.slice(-budget.tail)
  }

  function typeTag(value) {
    try { return Object.prototype.toString.call(value) } catch (error) { return '' }
  }

  function safeString(value) {
    try { return String(value) } catch (error) { return '' }
  }

  function safeByteCount(value) {
    var number = Number(value)
    return Number.isSafeInteger(number) && number >= 0 ? number : 0
  }

  function isErrorLike(value, tag) {
    if (tag === '[object Error]' || tag === '[object DOMException]') return true
    var descriptors
    try { descriptors = Object.getOwnPropertyDescriptors(value) } catch (error) { descriptors = {} }
    var stack = descriptors.stack
    return Boolean(
      (stack && (Object.prototype.hasOwnProperty.call(stack, 'value') || typeof stack.get === 'function')) ||
      (descriptors.message && Object.prototype.hasOwnProperty.call(descriptors.message, 'value'))
    )
  }

  function stackFrames(stack) {
    var lines = String(stack || '').split('\n')
    var frames = []
    for (var index = 1; index < lines.length; index++) {
      var line = lines[index].trim()
      if (!line) continue
      if (/^at\s/i.test(line)) frames.push(line)
    }
    return frames
  }

  // Error-like values keep `name: message` plus the first stack frame; the
  // remaining frames collapse to a count so long stacks stay cheap to copy.
  function summarizeError(value) {
    var name = safeString(value.name)
    var message = safeString(value.message)
    var text = (name || 'Error') + (message ? ': ' + message : '')
    var stack = safeString(value.stack)
    if (!stack) return text
    var frames = stackFrames(stack)
    if (!frames.length) return text
    var first = budgetText(frames[0], TOP_BUDGET)
    var remaining = frames.length - ERROR_STACK_FRAMES
    var tail = remaining > 0
      ? '\n\u2026 ' + remaining + ' more frame' + (remaining === 1 ? '' : 's')
      : ''
    return text + '\n    ' + first + tail
  }

  function summarizeDate(value) {
    try {
      var time = value.getTime()
      if (typeof time !== 'number' || Number.isNaN(time)) return 'Date(Invalid)'
      return 'Date(' + value.toISOString() + ')'
    } catch (error) {
      return 'Date'
    }
  }

  function summarizeBlob(value, tag) {
    var name = tag === '[object File]' ? 'File' : 'Blob'
    var size = 0
    try { size = safeByteCount(value.size) } catch (error) {}
    return name + '(' + size + ' B)'
  }

  function summarizeMap(value, depth, seen) {
    var entries = []
    var count = 0
    try {
      value.forEach(function (item, key) {
        count++
        if (entries.length < MAX_ITEMS) {
          entries.push(
            summarize(key, depth + 1, seen, NESTED_BUDGET) + ' \u2192 ' +
            summarize(item, depth + 1, seen, NESTED_BUDGET)
          )
        }
      })
    } catch (error) {}
    return 'Map(' + count + ') {' + entries.join(', ') + (count > MAX_ITEMS ? ', \u2026' : '') + '}'
  }

  function summarizeSet(value, depth, seen) {
    var items = []
    var count = 0
    try {
      value.forEach(function (item) {
        count++
        if (items.length < MAX_ITEMS) items.push(summarize(item, depth + 1, seen, NESTED_BUDGET))
      })
    } catch (error) {}
    return 'Set(' + count + ') {' + items.join(', ') + (count > MAX_ITEMS ? ', \u2026' : '') + '}'
  }

  function summarizeArray(value, depth, seen) {
    var length = Number(value.length) || 0
    var items = []
    for (var index = 0; index < Math.min(length, MAX_ITEMS); index++) {
      var descriptor = Object.getOwnPropertyDescriptor(value, String(index))
      items.push(descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value')
        ? summarize(descriptor.value, depth + 1, seen, NESTED_BUDGET)
        : descriptor ? '[Accessor]' : '[Empty]')
    }
    return '[' + items.join(', ') + (length > MAX_ITEMS ? ', \u2026' : '') + ']'
  }

  function summarizeObject(value, depth, seen) {
    var descriptors
    try { descriptors = Object.getOwnPropertyDescriptors(value) } catch (error) { descriptors = {} }
    var keys = Object.keys(descriptors).filter(function (key) { return descriptors[key].enumerable })
    if (!keys.length) return '[Object]'
    var entries = []
    for (var index = 0; index < Math.min(keys.length, MAX_ITEMS); index++) {
      var key = keys[index]
      var descriptor = descriptors[key]
      entries.push(key + ': ' + (Object.prototype.hasOwnProperty.call(descriptor, 'value')
        ? summarize(descriptor.value, depth + 1, seen, NESTED_BUDGET)
        : '[Accessor]'))
    }
    return '{' + entries.join(', ') + (keys.length > MAX_ITEMS ? ', \u2026' : '') + '}'
  }

  function summarize(value, depth, seen, budget) {
    if (value === null) return 'null'
    if (value === undefined) return 'undefined'
    var type = typeof value
    if (type === 'string') return budgetText(value, budget || TOP_BUDGET)
    if (type === 'number' || type === 'boolean' || type === 'bigint') return String(value)
    if (type === 'symbol') return String(value)
    if (type === 'function') return '[Function]'

    var tag = typeTag(value)
    if (tag === '[object Date]') return summarizeDate(value)
    if (tag === '[object RegExp]') return safeString(value)
    if (tag === '[object Promise]') return 'Promise'
    if (tag === '[object WeakMap]') return 'WeakMap'
    if (tag === '[object WeakSet]') return 'WeakSet'
    if (tag === '[object Blob]' || tag === '[object File]') return summarizeBlob(value, tag)
    if (tag === '[object ArrayBuffer]') return 'ArrayBuffer(' + safeByteCount(value.byteLength) + ' B)'
    if (tag === '[object URL]') return safeString(value)
    var typedName = TYPED_ARRAY_TAGS[tag]
    if (typedName) return typedName + '(' + safeByteCount(value.length) + ')'

    if (isErrorLike(value, tag)) return summarizeError(value)
    if (seen.indexOf(value) !== -1) return '[Circular]'
    seen.push(value)
    var result
    if (tag === '[object Map]') result = summarizeMap(value, depth, seen)
    else if (tag === '[object Set]') result = summarizeSet(value, depth, seen)
    else if (depth >= MAX_DEPTH) result = Array.isArray(value) ? '[Array]' : '[Object]'
    else if (Array.isArray(value)) result = summarizeArray(value, depth, seen)
    else result = summarizeObject(value, depth, seen)
    seen.pop()
    return result
  }

  function formatArguments(args) {
    var parts = []
    for (var index = 0; index < args.length; index++) {
      parts.push(summarize(args[index], 0, [], TOP_BUDGET))
    }
    return clipped(parts.join(' '), MAX_MESSAGE_LENGTH)
  }

  function bucketOf(level) {
    return level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info'
  }

  var ALL_LEVELS = ['log', 'info', 'debug', 'trace', 'warn', 'error']
  var INFO_LEVELS = ['log', 'info', 'debug', 'trace']

  function install(target, options) {
    var existing = monitors.get(target)
    if (existing) {
      // srcdoc 导航复用同一个 WindowProxy，但每次导航会创建新的 realm 与
      // 新的 console；monitor 的包装必须重新绑定当前文档的 console，否则
      // 新文档里游戏打的日志会落在未包装的新 console 上而完全捕获不到。
      existing.rebind(target.console || {})
      return existing
    }
    options = options || {}
    var captureInfo = options.captureInfo === true

    // 分档保留：error / warn / info 各自最多保留最近 BUCKET_LIMITS 条，超过丢最旧。
    var buckets = { error: [], warn: [], info: [] }
    var nextSequence = 1

    function append(level, source, args) {
      var entry = {
        level: level,
        message: formatArguments(args),
        sequence: nextSequence++,
        source: source,
        time: Date.now(),
      }
      var bucket = buckets[bucketOf(level)]
      bucket.push(entry)
      if (bucket.length > BUCKET_LIMITS[bucketOf(level)]) bucket.shift()
    }

    var consoleObject = target.console || {}
    var wrappers = {}

    function bindWrappers() {
      ALL_LEVELS.forEach(function (level) {
        var original = consoleObject[level]
        if (typeof original !== 'function') return
        try {
          wrappers[level] = {
            original: original,
            wrapped: function () {
              append(level, 'console', arguments)
              return original.apply(consoleObject, arguments)
            },
          }
        } catch (error) {}
      })
    }

    function unbind() {
      ALL_LEVELS.forEach(function (level) {
        var entry = wrappers[level]
        if (entry && consoleObject[level] === entry.wrapped) consoleObject[level] = entry.original
      })
    }

    // 信息级（log/info/debug/trace）包装是否装上由 captureInfo 决定；
    // warn/error 始终包装。setCaptureInfo 可运行时动态增删，使开关在
    // iframe 已加载后也能立即改变捕获范围，不依赖引导时序。
    function applyCapture() {
      ;['warn', 'error'].forEach(function (level) {
        var entry = wrappers[level]
        if (entry && consoleObject[level] !== entry.wrapped) consoleObject[level] = entry.wrapped
      })
      INFO_LEVELS.forEach(function (level) {
        var entry = wrappers[level]
        if (!entry) return
        if (captureInfo && consoleObject[level] !== entry.wrapped) {
          consoleObject[level] = entry.wrapped
        } else if (!captureInfo && consoleObject[level] === entry.wrapped) {
          consoleObject[level] = entry.original
        }
      })
    }
    bindWrappers()
    applyCapture()

    function onWindowError(event) {
      append('error', 'window', [event && (event.error || event.message) || 'Unknown window error'])
    }
    function onUnhandledRejection(event) {
      append('error', 'promise', [event && event.reason || 'Unknown promise rejection'])
    }
    // 事件监听绑定在 WindowProxy 上，跨导航后旧 Window 的监听随旧 Window
    // 销毁，新 Window 需要重新绑定；install 与 rebind 都调用以确保当前
    // 文档的未捕获错误/拒绝进入监控。
    function bindEvents() {
      target.addEventListener('error', onWindowError)
      target.addEventListener('unhandledrejection', onUnhandledRejection)
    }
    bindEvents()

    function mergeSnapshots() {
      var copy = []
      BUCKET_ORDER.forEach(function (name) {
        buckets[name].forEach(function (entry) {
          copy.push({
            level: entry.level,
            message: entry.message,
            sequence: entry.sequence,
            source: entry.source,
            time: entry.time,
          })
        })
      })
      copy.sort(function (left, right) { return left.sequence - right.sequence })
      return copy
    }

    var monitor = {
      _console: consoleObject,
      captureInfo: captureInfo,
      clear: function () {
        BUCKET_ORDER.forEach(function (name) { buckets[name].length = 0 })
      },
      snapshot: function () {
        var counts = { error: 0, warn: 0, info: 0 }
        var copy = mergeSnapshots()
        copy.forEach(function (entry) { counts[bucketOf(entry.level)]++ })
        return { counts: counts, entries: copy, limit: BUCKET_LIMITS }
      },
      setCaptureInfo: function (enabled) {
        var next = enabled === true
        if (next === captureInfo) return
        captureInfo = next
        monitor.captureInfo = captureInfo
        applyCapture()
      },
      rebind: function (newConsole) {
        if (!newConsole || newConsole === consoleObject) return
        unbind()
        consoleObject = newConsole
        wrappers = {}
        bindWrappers()
        applyCapture()
        bindEvents()
        monitor._console = consoleObject
      },
    }
    monitors.set(target, monitor)
    return monitor
  }

  DCWeb.ConsoleMonitor = {
    install: install,
    serializeArgs: function (args) { return formatArguments(args) },
    serializeValue: function (value) { return summarize(value, 0, [], TOP_BUDGET) },
  }
})(window)
