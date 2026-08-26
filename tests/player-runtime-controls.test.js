'use strict'

const assert = require('node:assert/strict')

global.window = {}
require('../js/kernel/namespace.js')
require('../js/kernel/console-monitor.js')
require('../js/shell/player-runtime-controls.js')

const events = []
class RealmKeyboardEvent {
  constructor(type, options) {
    this.type = type
    Object.assign(this, options)
  }
}

let cleared = 0
const activeElement = { dispatchEvent(event) { events.push(event); return true } }
const frame = {
  contentWindow: {
    KeyboardEvent: RealmKeyboardEvent,
    api: {
      __dcDiagnostics: {
        clear() { cleared++ },
        snapshot() {
          return {
            entries: [
              { level: 'warn', message: 'warning', sequence: 1, source: 'console', time: 10 },
              { level: 'error', message: 'failure', sequence: 2, source: 'window', time: 20 },
            ],
            limit: { error: 30, warn: 30, info: 30 },
          }
        },
      },
    },
    document: { activeElement },
  },
}

const controls = new window.DCWeb.PlayerRuntimeControls(frame)
const layoutIds = window.DCWeb.PlayerRuntimeControls.keyboardLayout().flat().filter((item) => !item.spacer).map((item) => item.id)
assert.ok(layoutIds.length > 80)
assert.ok(layoutIds.includes('f1'))
assert.ok(layoutIds.includes('f12'))
assert.ok(layoutIds.includes('keya'))
assert.ok(layoutIds.includes('arrowright'))

assert.equal(controls.keyDown('controlleft'), true)
assert.equal(controls.keyDown('controlleft'), false)
assert.equal(events[0].type, 'keydown')
assert.equal(events[0].key, 'Control')
assert.equal(events[0].code, 'ControlLeft')
assert.equal(events[0].keyCode, 17)
assert.equal(events[0].which, 17)
assert.equal(controls.keyUp('controlleft'), true)
assert.equal(events[1].type, 'keyup')

assert.equal(controls.tapKey('enter'), true)
assert.deepEqual(events.slice(2).map((event) => event.type), ['keydown', 'keyup'])
assert.equal(events[2].keyCode, 13)
assert.equal(controls.tapKey('unsupported'), false)

controls.keyDown('controlleft')
controls.keyDown('shiftleft')
controls.tapKey('keya')
const shiftedKeyDown = events.findLast((event) => event.type === 'keydown' && event.code === 'KeyA')
assert.equal(shiftedKeyDown.key, 'A')
assert.equal(shiftedKeyDown.ctrlKey, true)
assert.equal(shiftedKeyDown.shiftKey, true)
controls.releaseAll()

controls.tapKey('f12')
const functionKeyDown = events.findLast((event) => event.type === 'keydown' && event.code === 'F12')
assert.equal(functionKeyDown.keyCode, 123)

controls.keyDown('arrowleft')
controls.keyDown('space')
controls.releaseAll()
assert.deepEqual(Object.keys(controls.pressed), [])
assert.deepEqual(events.slice(-2).map((event) => event.type), ['keyup', 'keyup'])

let diagnostics = controls.readDiagnostics()
assert.equal(diagnostics.available, true)
assert.deepEqual(diagnostics.counts, { error: 1, warn: 1, info: 0 })
assert.deepEqual(diagnostics.entries.map((entry) => entry.level), ['warn', 'error'])
diagnostics = controls.clearDiagnostics()
assert.equal(cleared, 1)
assert.equal(diagnostics.available, true)

// 调试 eval：在目标 realm 中执行脚本，返回值由宿主 ConsoleMonitor 序列化。
// console.log/warn/error 输出不再在此收集——调试控制台开启时由 ConsoleMonitor
// 信息级捕获自然进入日志流，避免双重显示。
const vm = require('node:vm')
const evalSandbox = { console: { log() {}, warn() {}, error() {} } }
vm.createContext(evalSandbox)
const evalTarget = {
  eval(code) { return vm.runInContext(code, evalSandbox) },
}
const evalControls = new window.DCWeb.PlayerRuntimeControls({ contentWindow: evalTarget })

let evalResult = evalControls.evaluate('1 + 2')
assert.equal(evalResult.ok, true)
assert.equal(evalResult.value.type, 'number')
assert.equal(evalResult.value.text, '3')

evalResult = evalControls.evaluate('({ a: 1, b: "x" })')
assert.equal(evalResult.ok, true)
assert.equal(evalResult.value.type, 'object')
assert.equal(evalResult.value.text, '{a: 1, b: x}')

evalResult = evalControls.evaluate('undefined')
assert.equal(evalResult.ok, true)
assert.equal(evalResult.value.type, 'undefined')
assert.equal(evalResult.value.text, 'undefined')

evalResult = evalControls.evaluate('console.log("hi", 1)')
assert.equal(evalResult.ok, true)
assert.equal(evalResult.value.type, 'undefined')
assert.equal(evalResult.value.text, 'undefined')

evalResult = evalControls.evaluate('throw new Error("eval boom")')
assert.equal(evalResult.ok, false)
assert.equal(evalResult.value, null)
assert.match(evalResult.error, /eval boom/)

// 空输入与无会话时返回不可用，不抛异常
assert.equal(evalControls.evaluate('   ').unavailable, true)
const unavailableControls = new window.DCWeb.PlayerRuntimeControls({})
assert.equal(unavailableControls.evaluate('1').unavailable, true)

console.log('Player runtime controls tests passed')
