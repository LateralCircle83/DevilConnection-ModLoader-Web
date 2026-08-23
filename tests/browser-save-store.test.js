'use strict'

const assert = require('node:assert/strict')

function createLocalStorage() {
  const values = new Map()
  let failOnSet = null
  return {
    get length() { return values.size },
    failNextSet(key) { failOnSet = key },
    getItem(key) { return values.has(key) ? values.get(key) : null },
    key(index) { return Array.from(values.keys())[index] || null },
    removeItem(key) { values.delete(key) },
    setItem(key, value) {
      if (failOnSet && (failOnSet === '*' || failOnSet === key)) {
        failOnSet = null
        const error = new Error("Failed to execute 'setItem' on 'Storage': Setting the value exceeded the quota")
        error.name = 'QuotaExceededError'
        throw error
      }
      values.set(key, String(value))
    },
    values,
  }
}

function createIndexedDB(initialEntries) {
  const stores = {
    meta: new Map(),
    pending: new Map(),
    saves: new Map(initialEntries || []),
  }
  let failNextWrite = false
  let failNextWriteStore = null
  let holdNextWrite = false
  let heldWrite = null
  let resolveHeldWrite = null
  let closeCount = 0
  let pendingReads = 0
  const database = {
    objectStoreNames: {
      contains(name) { return Object.prototype.hasOwnProperty.call(stores, name) },
    },
    close() { closeCount++ },
    createObjectStore(name) { if (!Object.prototype.hasOwnProperty.call(stores, name)) stores[name] = new Map() },
    transaction(storeNames, mode) {
      const names = Array.isArray(storeNames) ? storeNames : [storeNames]
      const operations = []
      let completionScheduled = false
      const transaction = {
        error: null,
        objectStore(name) {
          if (!Object.prototype.hasOwnProperty.call(stores, name)) throw new Error('Unknown object store: ' + name)
          const store = stores[name]
          return {
            clear() { operations.push({ store: name, type: 'clear' }); scheduleCompletion() },
            delete(key) { operations.push({ key, store: name, type: 'delete' }); scheduleCompletion() },
            get(key) {
              const request = {}
              pendingReads++
              setImmediate(function () {
                pendingReads--
                if (request.onsuccess) request.onsuccess({ target: { result: store.has(key) ? store.get(key) : undefined } })
              })
              return request
            },
            openCursor() {
              const request = {}
              const entries = Array.from(store.entries())
              let index = 0
              function emit() {
                const entry = entries[index++]
                const cursor = entry ? {
                  key: entry[0],
                  value: entry[1],
                  continue() { setImmediate(emit) },
                } : null
                if (request.onsuccess) request.onsuccess({ target: { result: cursor } })
                if (!cursor && transaction.oncomplete) transaction.oncomplete()
              }
              setImmediate(emit)
              return request
            },
            put(value, key) { operations.push({ key, store: name, type: 'put', value }); scheduleCompletion() },
          }
        },
      }

      function scheduleCompletion() {
        if (mode !== 'readwrite' || completionScheduled) return
        completionScheduled = true
        setImmediate(function attempt() {
          if (pendingReads > 0) {
            setImmediate(attempt)
            return
          }
          if (holdNextWrite) {
            holdNextWrite = false
            heldWrite = finish
            if (resolveHeldWrite) resolveHeldWrite()
            resolveHeldWrite = null
            return
          }
          finish()
        })

        function finish() {
          if (failNextWrite && (!failNextWriteStore || names.indexOf(failNextWriteStore) !== -1)) {
            failNextWrite = false
            failNextWriteStore = null
            transaction.error = new Error('Injected IndexedDB transaction failure')
            if (transaction.onerror) transaction.onerror()
            return
          }
          operations.forEach(function (operation) {
            const targetStore = stores[operation.store]
            if (operation.type === 'clear') targetStore.clear()
            if (operation.type === 'delete') targetStore.delete(operation.key)
            if (operation.type === 'put') targetStore.set(operation.key, operation.value)
          })
          if (transaction.oncomplete) transaction.oncomplete()
        }
      }

      if (mode === 'readwrite') scheduleCompletion()
      return transaction
    },
  }
  return {
    get closeCount() { return closeCount },
    failNextWrite(storeName) { failNextWrite = true; failNextWriteStore = storeName || null },
    holdNextWrite() {
      holdNextWrite = true
      return new Promise((resolve) => { resolveHeldWrite = resolve })
    },
    open() {
      const request = { result: database }
      setImmediate(function () {
        if (request.onupgradeneeded) request.onupgradeneeded({ target: { result: database, oldVersion: 0 } })
        if (request.onsuccess) request.onsuccess()
      })
      return request
    },
    releaseWrite() {
      if (!heldWrite) throw new Error('No held IndexedDB transaction')
      const finish = heldWrite
      heldWrite = null
      finish()
    },
    stores,
    values: stores.saves,
  }
}

function createTarget(indexedDB, localStorage, navigator) {
  const listeners = {}
  const rootAttributes = new Map()
  return {
    CustomEvent: function CustomEvent() {},
    addEventListener(type, handler) { listeners[type] = handler },
    clearTimeout,
    console: { error() {} },
    document: {
      addEventListener(type, handler) { listeners[type] = handler },
      documentElement: {
        getAttribute(name) { return rootAttributes.get(name) || null },
        removeAttribute(name) { rootAttributes.delete(name) },
        setAttribute(name, value) { rootAttributes.set(name, String(value)) },
      },
      visibilityState: 'visible',
    },
    dispatchEvent() {},
    indexedDB,
    listeners,
    localStorage: localStorage || createLocalStorage(),
    navigator: navigator || null,
    setTimeout,
  }
}

function createStorageManager(estimateResult, persistResult) {
  return {
    estimate() { return Promise.resolve(estimateResult || { quota: 1000, usage: 100 }) },
    persist() { return Promise.resolve(persistResult === undefined ? true : persistResult) },
  }
}

global.window = {}
require('../js/kernel/namespace.js')
require('../js/kernel/browser-save-store.js')
require('../js/shell/save-manager.js')
const JSZip = require('../js/vendor/jszip.min.js')
const LZString = require('../js/vendor/lz-string.min.js')

const BrowserSaveStore = window.DCWeb.BrowserSaveStore

function assertJournalCleared(indexedDB, localStorage) {
  const journal = indexedDB.stores.pending.get(BrowserSaveStore.pendingJournalKey)
  assert.ok(journal)
  assert.equal(journal.reset, false)
  assert.deepEqual(journal.operations, [])
  assert.equal(localStorage.getItem(BrowserSaveStore.journalKey), null)
}

function journalRecord(revision, operations, extra) {
  return Object.assign({
    epoch: 'test-epoch',
    operations: operations || [],
    reset: false,
    revision: revision,
    version: 1,
  }, extra || {})
}

async function waitForPending(indexedDB, predicate) {
  while (!predicate(indexedDB.stores.pending.get(BrowserSaveStore.pendingJournalKey))) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

async function testWriteAheadRetry() {
  const indexedDB = createIndexedDB([['save', 'old']])
  const target = createTarget(indexedDB)
  const store = BrowserSaveStore.create(target)
  await store.ready

  store.setItem('save', 'new')
  await waitForPending(indexedDB, (journal) => journal && journal.operations.length === 1)
  const pending = indexedDB.stores.pending.get(BrowserSaveStore.pendingJournalKey)
  assert.ok(pending)
  assert.deepEqual(pending.operations, [{ key: 'save', type: 'set', value: 'new' }])

  indexedDB.failNextWrite()
  await assert.rejects(store.flush(), /Injected IndexedDB transaction failure/)
  assert.equal(indexedDB.values.get('save'), 'old')
  assert.equal(store.getItem('save'), 'new')
  assert.ok(indexedDB.stores.pending.has(BrowserSaveStore.pendingJournalKey))
  assert.match(target.document.documentElement.getAttribute('data-dc-storage-error'), /Injected IndexedDB transaction failure/)

  await store.flush()
  assert.equal(indexedDB.values.get('save'), 'new')
  assertJournalCleared(indexedDB, target.localStorage)
  assert.equal(target.document.documentElement.getAttribute('data-dc-storage-pending'), '0')
  assert.equal(target.document.documentElement.getAttribute('data-dc-storage-error'), null)
}

async function testFallbackOverridesStaleIndexedDb() {
  const localStorage = createLocalStorage()
  localStorage.setItem('dc-shell:save', 'newer-fallback')
  const indexedDB = createIndexedDB([['save', 'stale-indexeddb']])
  const store = BrowserSaveStore.create(createTarget(indexedDB, localStorage))
  await store.ready

  assert.equal(store.getItem('save'), 'newer-fallback')
  assert.equal(indexedDB.values.get('save'), 'newer-fallback')
  assert.equal(localStorage.getItem('dc-shell:save'), null)
  assert.equal(localStorage.getItem(BrowserSaveStore.journalKey), null)
}

async function testJournalRecoversAfterReload() {
  const localStorage = createLocalStorage()
  const indexedDB = createIndexedDB([['save', 'old']])
  const first = BrowserSaveStore.create(createTarget(indexedDB, localStorage))
  await first.ready
  first.setItem('save', 'new-before-reload')
  await waitForPending(indexedDB, (journal) => journal && journal.operations.length === 1)
  clearTimeout(first.flushTimer)
  first.flushTimer = null

  const recovered = BrowserSaveStore.create(createTarget(indexedDB, localStorage))
  await recovered.ready
  assert.equal(recovered.getItem('save'), 'new-before-reload')
  assert.equal(indexedDB.values.get('save'), 'new-before-reload')
  assertJournalCleared(indexedDB, localStorage)
}

async function testNewWriteSurvivesOlderTransactionCompletion() {
  const indexedDB = createIndexedDB()
  const store = BrowserSaveStore.create(createTarget(indexedDB))
  await store.ready
  store.setItem('save', 'first')
  const writeHeld = indexedDB.holdNextWrite()
  const firstFlush = store.flush()
  await writeHeld

  store.setItem('save', 'second')
  indexedDB.releaseWrite()
  await firstFlush

  // The in-flight flush waited for the second record, so both writes are durable.
  assert.equal(indexedDB.values.get('save'), 'second')
  assert.equal(store.getItem('save'), 'second')
  await store.flush()
  assert.equal(indexedDB.values.get('save'), 'second')
}

async function testHostStoreSeesIframeJournal() {
  const localStorage = createLocalStorage()
  const indexedDB = createIndexedDB([['save', 'old']])
  const hostStore = BrowserSaveStore.create(createTarget(indexedDB, localStorage))
  const frameStore = BrowserSaveStore.create(createTarget(indexedDB, localStorage))
  await Promise.all([hostStore.ready, frameStore.ready])

  frameStore.setItem('save', 'from-frame')
  await waitForPending(indexedDB, (journal) => journal && journal.operations.length === 1)
  clearTimeout(frameStore.flushTimer)
  frameStore.flushTimer = null
  assert.equal(hostStore.getItem('save'), 'old')

  assert.deepEqual(await hostStore.readEntries(), { save: 'from-frame' })
  assert.equal(indexedDB.values.get('save'), 'from-frame')
  assertJournalCleared(indexedDB, localStorage)
}

async function testCommittedNewerJournalSupersedesStaleStore() {
  const localStorage = createLocalStorage()
  const indexedDB = createIndexedDB()
  const staleStore = BrowserSaveStore.create(createTarget(indexedDB, localStorage))
  await staleStore.ready
  staleStore.setItem('save', 'stale')
  await waitForPending(indexedDB, (journal) => journal && journal.operations.length === 1)
  indexedDB.failNextWrite()
  await assert.rejects(staleStore.flush(), /Injected IndexedDB transaction failure/)

  const currentStore = BrowserSaveStore.create(createTarget(indexedDB, localStorage))
  await currentStore.ready
  currentStore.setItem('save', 'current')
  await currentStore.flush()
  assert.equal(indexedDB.values.get('save'), 'current')

  await staleStore.flush()
  assert.equal(indexedDB.values.get('save'), 'current')
  assertJournalCleared(indexedDB, localStorage)
}

async function testFallbackDeleteDoesNotResurrect() {
  const localStorage = createLocalStorage()
  const fallback = BrowserSaveStore.create(createTarget(null, localStorage))
  await fallback.ready
  fallback.removeItem('save')
  await fallback.flush()
  assert.notEqual(localStorage.getItem(BrowserSaveStore.journalKey), null)

  const indexedDB = createIndexedDB([['save', 'stale-indexeddb']])
  const recovered = BrowserSaveStore.create(createTarget(indexedDB, localStorage))
  await recovered.ready

  assert.equal(recovered.getItem('save'), null)
  assert.equal(indexedDB.values.has('save'), false)
  assertJournalCleared(indexedDB, localStorage)
}

async function testFallbackReplacementDoesNotRestoreRemovedKeys() {
  const localStorage = createLocalStorage()
  const fallback = BrowserSaveStore.create(createTarget(null, localStorage))
  await fallback.ready
  await fallback.replaceEntries({ keep: 'new' })

  const indexedDB = createIndexedDB([['keep', 'old'], ['remove', 'stale']])
  const recovered = BrowserSaveStore.create(createTarget(indexedDB, localStorage))
  await recovered.ready

  assert.deepEqual(await recovered.readEntries(), { keep: 'new' })
  assert.deepEqual(Object.fromEntries(indexedDB.values), { keep: 'new' })
  assertJournalCleared(indexedDB, localStorage)
}

async function testFailedReplacementDoesNotReplay() {
  const localStorage = createLocalStorage()
  const indexedDB = createIndexedDB([['save', 'original']])
  const target = createTarget(indexedDB, localStorage)
  const store = BrowserSaveStore.create(target)
  await store.ready

  indexedDB.failNextWrite('saves')
  await assert.rejects(store.replaceEntries({ replacement: 'rejected' }), /Injected IndexedDB transaction failure/)
  assert.deepEqual(Object.fromEntries(indexedDB.values), { save: 'original' })
  assert.equal(store.getItem('save'), 'original')
  assert.equal(store.getItem('replacement'), null)
  assertJournalCleared(indexedDB, localStorage)
}

async function testPageHideFlushesAndClosesDatabase() {
  const indexedDB = createIndexedDB()
  const target = createTarget(indexedDB)
  const store = BrowserSaveStore.create(target)
  await store.ready
  store.setItem('save', 'before-pagehide')

  target.listeners.pagehide()
  await store.close()
  await store.close()

  assert.equal(indexedDB.values.get('save'), 'before-pagehide')
  assert.equal(indexedDB.closeCount, 1)
  assert.equal(store.db, null)
  assertJournalCleared(indexedDB, target.localStorage)
}

async function testFailedPageHideFlushStillClosesDatabase() {
  const indexedDB = createIndexedDB()
  const target = createTarget(indexedDB)
  const store = BrowserSaveStore.create(target)
  await store.ready
  store.setItem('save', 'recover-next-session')
  await waitForPending(indexedDB, (journal) => journal && journal.operations.length === 1)
  indexedDB.failNextWrite()

  target.listeners.pagehide()
  await assert.rejects(store.close(), /Injected IndexedDB transaction failure/)

  assert.equal(indexedDB.closeCount, 1)
  assert.equal(store.db, null)
  assert.ok(indexedDB.stores.pending.has(BrowserSaveStore.pendingJournalKey))
}

async function testJournalWriteFailureAbortsUpdateEntries() {
  const localStorage = createLocalStorage()
  const indexedDB = createIndexedDB([['save', 'old']])
  const target = createTarget(indexedDB, localStorage)
  const store = BrowserSaveStore.create(target)
  await store.ready

  indexedDB.failNextWrite('pending')
  await assert.rejects(store.updateEntries({ save: 'new' }), /已中止/)
  assert.equal(indexedDB.values.get('save'), 'old')
  assert.equal(store.getItem('save'), 'old')
  assert.equal(indexedDB.stores.pending.has(BrowserSaveStore.pendingJournalKey), false)
  assert.match(target.document.documentElement.getAttribute('data-dc-storage-error'), /无法写入本地存档恢复日志/)
}

async function testJournalWriteFailureAbortsReplaceEntries() {
  const localStorage = createLocalStorage()
  const indexedDB = createIndexedDB([['save', 'old']])
  const target = createTarget(indexedDB, localStorage)
  const store = BrowserSaveStore.create(target)
  await store.ready

  indexedDB.failNextWrite('pending')
  await assert.rejects(store.replaceEntries({ replacement: 'rejected' }), /已中止/)
  assert.deepEqual(Object.fromEntries(indexedDB.values), { save: 'old' })
  assert.equal(store.getItem('save'), 'old')
  assert.equal(store.getItem('replacement'), null)
  assert.equal(indexedDB.stores.pending.has(BrowserSaveStore.pendingJournalKey), false)
}

async function testJournalWriteFailureAbortsRemoveEntries() {
  const localStorage = createLocalStorage()
  const indexedDB = createIndexedDB([['save', 'old']])
  const target = createTarget(indexedDB, localStorage)
  const store = BrowserSaveStore.create(target)
  await store.ready

  indexedDB.failNextWrite('pending')
  await assert.rejects(store.removeEntries(['save']), /已中止/)
  assert.equal(indexedDB.values.get('save'), 'old')
  assert.equal(store.getItem('save'), 'old')
  assert.equal(indexedDB.stores.pending.has(BrowserSaveStore.pendingJournalKey), false)
}

async function testSetItemJournalFailureRollsBackCache() {
  const localStorage = createLocalStorage()
  const indexedDB = createIndexedDB([['save', 'old']])
  const target = createTarget(indexedDB, localStorage)
  const store = BrowserSaveStore.create(target)
  await store.ready

  indexedDB.failNextWrite('pending')
  store.setItem('save', 'new')
  await store.flush()
  assert.equal(store.getItem('save'), 'old')
  assert.equal(indexedDB.values.get('save'), 'old')
  assert.equal(store.flushTimer, null)
  assert.equal(indexedDB.stores.pending.has(BrowserSaveStore.pendingJournalKey), false)
  assert.match(target.document.documentElement.getAttribute('data-dc-storage-error'), /无法写入本地存档恢复日志/)
}

async function testRemoveItemJournalFailureRollsBackCache() {
  const localStorage = createLocalStorage()
  const indexedDB = createIndexedDB([['save', 'old']])
  const store = BrowserSaveStore.create(createTarget(indexedDB, localStorage))
  await store.ready

  indexedDB.failNextWrite('pending')
  store.removeItem('save')
  await store.flush()
  assert.equal(store.getItem('save'), 'old')
  assert.equal(indexedDB.values.get('save'), 'old')
  assert.equal(store.flushTimer, null)
  assert.equal(indexedDB.stores.pending.has(BrowserSaveStore.pendingJournalKey), false)
}

async function testCommittedJournalDroppedWhenNotAheadOfWatermark() {
  const localStorage = createLocalStorage()
  const indexedDB = createIndexedDB([['save', 'newer']])
  indexedDB.stores.pending.set(BrowserSaveStore.pendingJournalKey, journalRecord(5, [{ key: 'save', type: 'set', value: 'older' }], { epoch: 'old-session' }))
  indexedDB.stores.meta.set(BrowserSaveStore.metaKey, { revision: 6 })
  const store = BrowserSaveStore.create(createTarget(indexedDB, localStorage))
  await store.ready

  assert.equal(store.getItem('save'), 'newer')
  assert.equal(indexedDB.values.get('save'), 'newer')
  assert.equal(store.committedRevision, 6)
  assertJournalCleared(indexedDB, localStorage)
}

async function testPendingJournalReplayedWhenAheadOfWatermark() {
  const localStorage = createLocalStorage()
  const indexedDB = createIndexedDB([['save', 'old']])
  indexedDB.stores.pending.set(BrowserSaveStore.pendingJournalKey, journalRecord(3, [{ key: 'save', type: 'set', value: 'recovered' }], { epoch: 'old-session' }))
  indexedDB.stores.meta.set(BrowserSaveStore.metaKey, { revision: 1 })
  const store = BrowserSaveStore.create(createTarget(indexedDB, localStorage))
  await store.ready

  assert.equal(store.getItem('save'), 'recovered')
  assert.equal(indexedDB.values.get('save'), 'recovered')
  assert.equal(store.committedRevision, 3)
  assert.deepEqual(indexedDB.stores.meta.get(BrowserSaveStore.metaKey), { revision: 3 })
  assertJournalCleared(indexedDB, localStorage)
}

async function testLegacyLocalStorageJournalMigratesToPending() {
  const localStorage = createLocalStorage()
  localStorage.setItem(BrowserSaveStore.journalKey, JSON.stringify(journalRecord(2, [{ key: 'save', type: 'set', value: 'legacy' }], { epoch: 'legacy-session' })))
  const indexedDB = createIndexedDB([['save', 'old']])
  indexedDB.stores.meta.set(BrowserSaveStore.metaKey, { revision: 1 })
  const store = BrowserSaveStore.create(createTarget(indexedDB, localStorage))
  await store.ready

  assert.equal(store.getItem('save'), 'legacy')
  assert.equal(indexedDB.values.get('save'), 'legacy')
  assert.equal(localStorage.getItem(BrowserSaveStore.journalKey), null)
  assert.deepEqual(indexedDB.stores.meta.get(BrowserSaveStore.metaKey), { revision: 2 })
  assertJournalCleared(indexedDB, localStorage)
}

async function testWatermarkAdvancesAfterFlush() {
  const indexedDB = createIndexedDB()
  const target = createTarget(indexedDB)
  const store = BrowserSaveStore.create(target)
  await store.ready

  store.setItem('save', 'value')
  await store.flush()
  assert.equal(store.committedRevision, 1)
  assert.deepEqual(indexedDB.stores.meta.get(BrowserSaveStore.metaKey), { revision: 1 })
  assertJournalCleared(indexedDB, target.localStorage)
}

async function testFailedFlushKeepsWatermarkAndJournal() {
  const indexedDB = createIndexedDB([['save', 'old']])
  const target = createTarget(indexedDB)
  const store = BrowserSaveStore.create(target)
  await store.ready

  store.setItem('save', 'new')
  await waitForPending(indexedDB, (journal) => journal && journal.operations.length === 1)
  indexedDB.failNextWrite()
  await assert.rejects(store.flush(), /Injected IndexedDB transaction failure/)
  assert.equal(indexedDB.values.get('save'), 'old')
  assert.equal(indexedDB.stores.meta.has(BrowserSaveStore.metaKey), false)
  assert.equal(store.committedRevision, 0)
  assert.ok(indexedDB.stores.pending.has(BrowserSaveStore.pendingJournalKey))

  await store.flush()
  assert.equal(indexedDB.values.get('save'), 'new')
  assert.deepEqual(indexedDB.stores.meta.get(BrowserSaveStore.metaKey), { revision: 1 })
  assert.equal(store.committedRevision, 1)
  assertJournalCleared(indexedDB, target.localStorage)
}

async function testEpochRecorded() {
  const indexedDB = createIndexedDB()
  const target = createTarget(indexedDB)
  const store = BrowserSaveStore.create(target)
  await store.ready

  store.setItem('save', 'value')
  await waitForPending(indexedDB, (journal) => journal && journal.operations.length === 1)
  const journal = indexedDB.stores.pending.get(BrowserSaveStore.pendingJournalKey)
  assert.ok(journal)
  assert.equal(typeof journal.epoch, 'string')
  assert.ok(journal.epoch.length > 0)
  assert.equal(journal.epoch, store.epoch)
}

async function testFallbackJournalWriteFailureAborts() {
  const localStorage = createLocalStorage()
  const target = createTarget(null, localStorage)
  const store = BrowserSaveStore.create(target)
  await store.ready

  localStorage.failNextSet(BrowserSaveStore.journalKey)
  await assert.rejects(store.updateEntries({ save: 'new' }), /已中止/)
  assert.equal(store.getItem('save'), null)
  assert.equal(localStorage.getItem(BrowserSaveStore.journalKey), null)
  assert.match(target.document.documentElement.getAttribute('data-dc-storage-error'), /无法写入本地存档恢复日志/)
}

async function testBudgetPreflightRejectsOverHardLimit() {
  const indexedDB = createIndexedDB([['save', 'old']])
  const target = createTarget(indexedDB, undefined, { storage: createStorageManager({ quota: 1000, usage: 980 }) })
  const store = BrowserSaveStore.create(target)
  await store.ready

  await assert.rejects(store.updateEntries({ big: 'x'.repeat(100) }), /存储空间不足/)
  assert.equal(indexedDB.values.get('save'), 'old')
  assert.equal(indexedDB.stores.pending.has(BrowserSaveStore.pendingJournalKey), false)
  assert.equal(store.getItem('big'), null)
}

async function testBudgetPublishedAndPressure() {
  const indexedDB = createIndexedDB()
  const target = createTarget(indexedDB, undefined, { storage: createStorageManager({ quota: 1000, usage: 850 }) })
  const store = BrowserSaveStore.create(target)
  await store.ready

  assert.equal(target.document.documentElement.getAttribute('data-dc-storage-quota'), '1000')
  assert.equal(target.document.documentElement.getAttribute('data-dc-storage-usage'), '850')
  assert.equal(target.document.documentElement.getAttribute('data-dc-storage-pressure'), 'warning')
  assert.equal(store.budget().pressure, 'warning')
}

async function testPersistRequested() {
  const indexedDB = createIndexedDB()
  const target = createTarget(indexedDB, undefined, { storage: createStorageManager({ quota: 1000, usage: 100 }, true) })
  const store = BrowserSaveStore.create(target)
  await store.ready

  assert.equal(store.persistent, true)
  assert.equal(target.document.documentElement.getAttribute('data-dc-storage-persistent'), 'true')
}

async function testIframeStoreSkipsPersistenceRequest() {
  const indexedDB = createIndexedDB()
  const navigator = { storage: createStorageManager({ quota: 1000, usage: 100 }, true) }
  const target = createTarget(indexedDB, undefined, navigator)
  let persistCalls = 0
  navigator.storage.persist = function () {
    persistCalls++
    return Promise.resolve(true)
  }
  const store = BrowserSaveStore.create(target, { requestPersistence: false })
  await store.ready

  assert.equal(persistCalls, 0)
  assert.equal(store.persistent, false)
}

async function testExportCarriesOnlyOriginalKeys() {
  const indexedDB = createIndexedDB([
    ['DevilConnection_sf', 'sfdata'],
    ['DevilConnection_tyrano_data', 'savedata'],
    ['NEO', 'neodata'],
    ['file:plugins/example.json', '{"enabled":true}'],
    ['mod_config_demo', '{"v":1}'],
  ])
  indexedDB.stores.meta.set(BrowserSaveStore.metaKey, { revision: 1 })
  indexedDB.stores.pending.set(BrowserSaveStore.pendingJournalKey, journalRecord(1, [], { epoch: 'stale-session' }))
  const target = createTarget(indexedDB)
  target.JSZip = JSZip
  target.LZString = LZString
  const store = BrowserSaveStore.create(target)
  await store.ready

  // Residual localStorage noise must never reach the export.
  target.localStorage.setItem('dc-shell:file:stale.json', 'stale')
  target.localStorage.setItem(BrowserSaveStore.journalKey, JSON.stringify(journalRecord(99, [], { epoch: 'noise' })))

  const manager = new window.DCWeb.SaveManager(target, store)
  const exported = await manager.createExport()
  assert.equal(exported.count, 3)
  assert.equal(exported.fileName, 'DevilConnection_saves.zip')
  const archive = await JSZip.loadAsync(await exported.blob.arrayBuffer(), { checkCRC32: true })
  assert.deepEqual(Object.keys(archive.files).sort(), [
    'DevilConnection_sf.sav',
    'DevilConnection_tyrano_data.sav',
    'NEO.sav',
  ])
  assert.equal(await archive.file('DevilConnection_tyrano_data.sav').async('string'), 'savedata')
}

async function main() {
  const indexedDB = createIndexedDB()
  const target = createTarget(indexedDB)
  const store = BrowserSaveStore.create(target)
  await store.ready
  await store.replaceEntries({ alpha: '1', beta: '2' })
  assert.deepEqual(await store.readEntries(), { alpha: '1', beta: '2' })
  await store.replaceEntries({ gamma: '3' })
  assert.deepEqual(await store.readEntries(), { gamma: '3' })
  assert.deepEqual(Object.fromEntries(indexedDB.values), { gamma: '3' })
  await store.updateEntries({ gamma: 'updated', delta: '4' })
  assert.deepEqual(await store.readEntries(), { gamma: 'updated', delta: '4' })
  await store.removeEntries(['gamma'])
  assert.deepEqual(await store.readEntries(), { delta: '4' })

  const fallbackTarget = createTarget(null)
  const fallback = BrowserSaveStore.create(fallbackTarget)
  await fallback.ready
  await fallback.replaceEntries({ save: 'value' })
  assert.deepEqual(await fallback.readEntries(), { save: 'value' })
  assert.equal(fallbackTarget.localStorage.getItem('dc-shell:save'), 'value')
  await fallback.updateEntries({ save: 'updated', extra: 'kept' })
  assert.deepEqual(await fallback.readEntries(), { save: 'updated', extra: 'kept' })
  await fallback.removeEntries(['save'])
  assert.deepEqual(await fallback.readEntries(), { extra: 'kept' })
  await fallback.replaceEntries({})
  assert.deepEqual(await fallback.readEntries(), {})

  await testWriteAheadRetry()
  await testFallbackOverridesStaleIndexedDb()
  await testJournalRecoversAfterReload()
  await testNewWriteSurvivesOlderTransactionCompletion()
  await testHostStoreSeesIframeJournal()
  await testCommittedNewerJournalSupersedesStaleStore()
  await testFallbackDeleteDoesNotResurrect()
  await testFallbackReplacementDoesNotRestoreRemovedKeys()
  await testFailedReplacementDoesNotReplay()
  await testPageHideFlushesAndClosesDatabase()
  await testFailedPageHideFlushStillClosesDatabase()
  await testJournalWriteFailureAbortsUpdateEntries()
  await testJournalWriteFailureAbortsReplaceEntries()
  await testJournalWriteFailureAbortsRemoveEntries()
  await testSetItemJournalFailureRollsBackCache()
  await testRemoveItemJournalFailureRollsBackCache()
  await testCommittedJournalDroppedWhenNotAheadOfWatermark()
  await testPendingJournalReplayedWhenAheadOfWatermark()
  await testWatermarkAdvancesAfterFlush()
  await testFailedFlushKeepsWatermarkAndJournal()
  await testEpochRecorded()
  await testLegacyLocalStorageJournalMigratesToPending()
  await testFallbackJournalWriteFailureAborts()
  await testBudgetPreflightRejectsOverHardLimit()
  await testBudgetPublishedAndPressure()
  await testPersistRequested()
  await testIframeStoreSkipsPersistenceRequest()
  await testExportCarriesOnlyOriginalKeys()
  console.log('Browser save store tests passed')
}

main().catch(function (error) {
  console.error(error)
  process.exitCode = 1
})
