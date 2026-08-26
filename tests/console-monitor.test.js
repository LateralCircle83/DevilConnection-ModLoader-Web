'use strict'

const assert = require('node:assert/strict')

global.window = {}
require('../js/kernel/namespace.js')
require('../js/kernel/console-monitor.js')

function createTarget() {
  const listeners = {}
  const calls = []
  const record = function (level) {
    return function () { calls.push([level].concat(Array.from(arguments))) }
  }
  return {
    calls,
    listeners,
    console: {
      debug: record('debug'),
      error: record('error'),
      info: record('info'),
      log: record('log'),
      trace: record('trace'),
      warn: record('warn'),
    },
    addEventListener(type, listener) { listeners[type] = listener },
  }
}

const target = createTarget()
const monitor = window.DCWeb.ConsoleMonitor.install(target)
assert.equal(window.DCWeb.ConsoleMonitor.install(target), monitor)

// 捕获级别与来源：console.warn/error、window error、promise rejection
const circular = { id: 1 }
circular.self = circular
target.console.warn('circular', circular)
target.console.error(new Error('console failure'))
target.listeners.error({ error: new Error('window failure') })
target.listeners.unhandledrejection({ reason: new Error('promise failure') })

let snapshot = monitor.snapshot()
assert.deepEqual(snapshot.counts, { error: 3, warn: 1, info: 0 })
assert.equal(snapshot.entries.length, 4)
assert.match(snapshot.entries[0].message, /\[Circular\]/)
assert.match(snapshot.entries[1].message, /console failure/)
assert.equal(target.calls.length, 2)

// 懒 getter 不被读取，显示为 [Accessor]
let getterReads = 0
const lazy = {}
Object.defineProperty(lazy, 'secret', {
  enumerable: true,
  get() { getterReads++; return 'must not run' },
})
target.console.warn('lazy', lazy)
snapshot = monitor.snapshot()
assert.equal(getterReads, 0)
assert.match(snapshot.entries.at(-1).message, /secret: \[Accessor\]/)
assert.equal(target.calls.length, 3)
assert.equal(target.calls[2][2], lazy)

// 分档保留：warn 桶最多 30 条，超过丢最旧；error 桶不受影响
for (let index = 0; index < 170; index++) target.console.warn('entry', index)
snapshot = monitor.snapshot()
assert.equal(snapshot.counts.warn, 30)
assert.equal(snapshot.counts.error, 3)
assert.equal(snapshot.entries.length, 33)
assert.deepEqual(snapshot.limit, { error: 30, warn: 30, info: 30 })
const warnSequences = snapshot.entries.filter((entry) => entry.level === 'warn').map((entry) => entry.sequence)
assert.ok(warnSequences[0] > 1, 'oldest warn entries dropped')

// 默认（captureInfo 关闭）不捕获信息级 console.log
target.console.log('should not appear')
snapshot = monitor.snapshot()
assert.equal(snapshot.counts.info, 0)
assert.ok(!snapshot.entries.some((e) => e.message.includes('should not appear')))

// captureInfo=true：捕获 log/info/debug/trace，级别与来源保留
const infoTarget = createTarget()
const infoMonitor = window.DCWeb.ConsoleMonitor.install(infoTarget, { captureInfo: true })
infoTarget.console.log('log line')
infoTarget.console.info('info line')
infoTarget.console.debug('debug line')
infoTarget.console.trace('trace line')
infoTarget.console.warn('warn line')
infoTarget.console.error('error line')
snapshot = infoMonitor.snapshot()
assert.deepEqual(snapshot.counts, { error: 1, warn: 1, info: 4 })
assert.equal(snapshot.entries.length, 6)
assert.deepEqual(snapshot.entries.map((e) => e.level), ['log', 'info', 'debug', 'trace', 'warn', 'error'])
assert.deepEqual(snapshot.entries.map((e) => e.source), ['console', 'console', 'console', 'console', 'console', 'console'])

// 信息级分档独立保留：log 满 30 后丢最旧，不影响 warn/error 桶
for (let index = 0; index < 40; index++) infoTarget.console.log('info', index)
snapshot = infoMonitor.snapshot()
assert.equal(snapshot.counts.info, 30)
assert.equal(snapshot.counts.warn, 1)
assert.equal(snapshot.counts.error, 1)
const logMessages = snapshot.entries.filter((e) => e.level === 'log').map((e) => e.message)
assert.ok(logMessages.includes('info 39'), 'newest info kept')
assert.ok(!logMessages.includes('info 0'), 'oldest info dropped')

// setCaptureInfo：运行时动态切换信息级捕获（开关在 iframe 已加载后改变时使用）
const dynamicTarget = createTarget()
const dynamicMonitor = window.DCWeb.ConsoleMonitor.install(dynamicTarget) // 默认 captureInfo=false
dynamicTarget.console.log('not captured yet')
snapshot = dynamicMonitor.snapshot()
assert.equal(snapshot.counts.info, 0)

dynamicMonitor.setCaptureInfo(true)
dynamicTarget.console.log('now captured')
dynamicTarget.console.info('info now')
snapshot = dynamicMonitor.snapshot()
assert.equal(snapshot.counts.info, 2)

dynamicMonitor.setCaptureInfo(false)
dynamicTarget.console.log('dropped again')
snapshot = dynamicMonitor.snapshot()
assert.equal(snapshot.counts.info, 2, 'info capture disabled again')
assert.ok(!snapshot.entries.some((e) => e.message.includes('dropped again')), 'log no longer captured')

// warn/error 始终被捕获，不受 setCaptureInfo 影响
dynamicTarget.console.warn('always warn')
snapshot = dynamicMonitor.snapshot()
assert.equal(snapshot.counts.warn, 1)

// srcdoc 导航复用 WindowProxy：同一 target 第二次 install 时 console 是新的
// realm 对象，monitor 必须重新绑定新 console，否则新文档的日志完全捕获不到。
const navTarget = createTarget()
const navMonitor = window.DCWeb.ConsoleMonitor.install(navTarget) // captureInfo=false
const navConsole2 = { log() {}, info() {}, warn() {}, error() {}, debug() {}, trace() {} }
navTarget.console = navConsole2 // 模拟导航后的新 realm console
window.DCWeb.ConsoleMonitor.install(navTarget) // returned existing + rebind
navConsole2.warn('warn after navigation')
navConsole2.error('error after navigation')
snapshot = navMonitor.snapshot()
assert.equal(snapshot.counts.warn, 1, 'warn captured after navigation rebind')
assert.equal(snapshot.counts.error, 1, 'error captured after navigation rebind')
assert.ok(snapshot.entries.some((e) => e.message.includes('warn after navigation')))
// 旧 console 已卸载，不再产生捕获（且不再被包装）
navTarget.console = null

// captureInfo=true 时导航 rebind 后信息级也被捕获
const navInfoTarget = createTarget()
const navInfoMonitor = window.DCWeb.ConsoleMonitor.install(navInfoTarget, { captureInfo: true })
const navInfoConsole2 = { log() {}, info() {}, warn() {}, error() {}, debug() {}, trace() {} }
navInfoTarget.console = navInfoConsole2
window.DCWeb.ConsoleMonitor.install(navInfoTarget)
navInfoConsole2.log('log after nav')
snapshot = navInfoMonitor.snapshot()
assert.equal(snapshot.counts.info, 1, 'info captured after navigation rebind with captureInfo=true')

// 有界字符串：保留头尾，省略中间（头 200 + 尾 40）
const longOriginal = 'HEAD__' + 'x'.repeat(300) + '__TAIL'
infoTarget.console.warn('long', longOriginal)
snapshot = infoMonitor.snapshot()
const longMessage = snapshot.entries.at(-1).message
assert.ok(longMessage.includes('HEAD__'), 'long string head kept')
assert.ok(longMessage.includes('__TAIL'), 'long string tail kept')
assert.ok(longMessage.includes('\u2026'), 'long string abbreviated with ellipsis')
assert.ok(longMessage.length < longOriginal.length, 'long string shortened')

// Error 保留 name: message + 首个栈帧，其余栈帧折叠为计数
target.console.error(new Error('stacked'))
snapshot = monitor.snapshot()
const errorMessage = snapshot.entries.at(-1).message
assert.ok(errorMessage.includes('Error: stacked'), 'error name and message kept')
assert.match(errorMessage.split('\n')[1], /^\s+at\s/, 'first stack frame kept')
assert.match(errorMessage, /more frame/, 'remaining frames collapsed to a count')

// 非文本类型紧凑表示：Date / Map / Set / RegExp / Blob / ArrayBuffer / TypedArray
target.console.warn(new Date('2026-08-16T00:00:00.000Z'))
target.console.warn(new Map([['a', 1], ['b', 2]]))
target.console.warn(new Set([1, 2, 3]))
target.console.warn(/abc/i)
target.console.warn(new Blob([new Uint8Array(5)]))
target.console.warn(new ArrayBuffer(8))
target.console.warn(new Uint8Array(3))
snapshot = monitor.snapshot()
const messages = snapshot.entries.map((entry) => entry.message)
assert.ok(messages.some((m) => m.includes('Date(2026-08-16')), 'Date rendered')
assert.ok(messages.some((m) => m.includes('Map(2) {a \u2192 1, b \u2192 2}')), 'Map rendered')
assert.ok(messages.some((m) => m.includes('Set(3) {1, 2, 3}')), 'Set rendered')
assert.ok(messages.some((m) => m.includes('/abc/i')), 'RegExp rendered')
assert.ok(messages.some((m) => m.includes('Blob(5 B)')), 'Blob rendered')
assert.ok(messages.some((m) => m.includes('ArrayBuffer(8 B)')), 'ArrayBuffer rendered')
assert.ok(messages.some((m) => m.includes('Uint8Array(3)')), 'typed array rendered')

// 深度 4 以上折叠为 [Object]
const deep = { a: { b: { c: { d: { e: 1 } } } } }
target.console.warn('deep', deep)
snapshot = monitor.snapshot()
assert.match(snapshot.entries.at(-1).message, /{a: \{b: \{c: \{d: \[Object\]/, 'deep nesting folds')

// 嵌套字符串使用更小的值级预算（头 32 + 尾 16）
target.console.warn({ key: 'START' + 'y'.repeat(100) + 'END' })
snapshot = monitor.snapshot()
const nestedMessage = snapshot.entries.at(-1).message
assert.ok(nestedMessage.includes('START'), 'nested string head kept')
assert.ok(nestedMessage.includes('END'), 'nested string tail kept')
assert.ok(!nestedMessage.includes('y'.repeat(50)), 'nested string middle dropped')

monitor.clear()
snapshot = monitor.snapshot()
assert.equal(snapshot.entries.length, 0)
assert.deepEqual(snapshot.counts, { error: 0, warn: 0, info: 0 })

// 导出的序列化 API：供调试控制台复用（宿主侧处理 iframe realm 返回值）
const serializeValue = window.DCWeb.ConsoleMonitor.serializeValue
const serializeArgs = window.DCWeb.ConsoleMonitor.serializeArgs
assert.equal(typeof serializeValue, 'function')
assert.equal(typeof serializeArgs, 'function')
assert.equal(serializeValue('abc'), 'abc')
assert.equal(serializeValue(undefined), 'undefined')
assert.equal(serializeValue(null), 'null')
assert.equal(serializeValue(42), '42')
assert.match(serializeValue(new Map([['k', 1]])), /Map\(1\) \{k \u2192 1\}/)
assert.equal(serializeArgs(['a', 1, null]), 'a 1 null')
assert.match(serializeArgs(['x', new Date('2026-08-16T00:00:00.000Z')]), /^x Date\(2026-08-16/)

console.log('Console monitor tests passed')
