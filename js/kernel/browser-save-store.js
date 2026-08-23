;(function (global) {
  'use strict'

  var DCWeb = global.DCWeb
  var DB_NAME = 'devil_connection_web_shell'
  var STORE_NAME = 'saves'
  var META_STORE = 'meta'
  var META_WATERMARK_KEY = 'committedRevision'
  var PENDING_STORE = 'pending'
  var PENDING_JOURNAL_KEY = 'journal'
  var VERSION = 3
  var LOCAL_PREFIX = 'dc-shell:'
  var JOURNAL_KEY = LOCAL_PREFIX + '__dc_pending_v1__'
  var JOURNAL_VERSION = 1
  var PRESSURE_WARN_RATIO = 0.8
  var PRESSURE_HARD_RATIO = 0.95

  function createEpoch(target) {
    try {
      if (target.crypto && typeof target.crypto.randomUUID === 'function') return target.crypto.randomUUID()
    } catch (error) {}
    try {
      if (global.crypto && typeof global.crypto.randomUUID === 'function') return global.crypto.randomUUID()
    } catch (error) {}
    var bytes = new Uint32Array(2)
    try {
      if (target.crypto && typeof target.crypto.getRandomValues === 'function') {
        target.crypto.getRandomValues(bytes)
      } else if (global.crypto && typeof global.crypto.getRandomValues === 'function') {
        global.crypto.getRandomValues(bytes)
      }
    } catch (error) {}
    return Date.now().toString(36) + '-' + bytes[0].toString(36) + bytes[1].toString(36) + '-' + Math.random().toString(36).slice(2, 10)
  }

  function create(target) {
    var ownerDocument = target.document
    var sessionEpoch = createEpoch(target)
    var requestPersistenceOnInit = arguments.length < 2 || arguments[1] === undefined || arguments[1].requestPersistence !== false

    function reportError(error) {
      var message = String(error && error.message || error || 'Unknown storage error')
      target.console.error('[DC storage]', error)
      var root = ownerDocument && ownerDocument.documentElement
      if (root) root.setAttribute('data-dc-storage-error', message.slice(0, 500))
      try {
        target.dispatchEvent(new target.CustomEvent('dc-storage-error', { detail: { message: message } }))
      } catch (dispatchError) {}
    }

    function emptyJournal(revision, epoch) {
      return {
        epoch: epoch || sessionEpoch,
        operations: [],
        reset: false,
        revision: Number.isSafeInteger(revision) ? revision : 0,
        version: JOURNAL_VERSION,
      }
    }

    function cloneJournal(value) {
      var clone = emptyJournal(value && value.revision, value && value.epoch)
      clone.reset = Boolean(value && value.reset)
      clone.operations = (value && value.operations || []).map(function (operation) {
        return operation.type === 'set'
          ? { key: operation.key, type: 'set', value: operation.value }
          : { key: operation.key, type: 'remove' }
      })
      return clone
    }

    function normalizeJournal(value) {
      if (!value || value.version !== JOURNAL_VERSION || !Array.isArray(value.operations)) {
        throw new Error('Unsupported save journal format')
      }
      var journal = emptyJournal(Number.isSafeInteger(value.revision) && value.revision >= 0 ? value.revision : 0)
      journal.epoch = typeof value.epoch === 'string' && value.epoch ? value.epoch : sessionEpoch
      journal.reset = Boolean(value.reset)
      value.operations.forEach(function (operation) {
        if (!operation || typeof operation.key !== 'string' || (operation.type !== 'set' && operation.type !== 'remove')) return
        var existing = journal.operations.findIndex(function (item) { return item.key === operation.key })
        var normalized = operation.type === 'set'
          ? { key: operation.key, type: 'set', value: String(operation.value) }
          : { key: operation.key, type: 'remove' }
        if (existing === -1) journal.operations.push(normalized)
        else journal.operations[existing] = normalized
      })
      return journal
    }

    function readLocalJournal() {
      var raw
      try { raw = target.localStorage.getItem(JOURNAL_KEY) } catch (error) { return emptyJournal() }
      if (!raw) return emptyJournal()
      try {
        return normalizeJournal(JSON.parse(raw))
      } catch (error) {
        reportError(new Error('无法读取本地存档恢复日志：' + error.message))
        return emptyJournal()
      }
    }

    function readPendingJournal() {
      return new Promise(function (resolve) {
        var transaction
        try {
          transaction = storage.db.transaction(PENDING_STORE, 'readonly')
        } catch (error) {
          resolve(emptyJournal())
          return
        }
        var request
        try {
          request = transaction.objectStore(PENDING_STORE).get(PENDING_JOURNAL_KEY)
        } catch (error) {
          resolve(emptyJournal())
          return
        }
        request.onsuccess = function (event) {
          var value = event.target.result
          if (!value) {
            resolve(emptyJournal())
            return
          }
          try {
            resolve(normalizeJournal(value))
          } catch (error) {
            reportError(new Error('无法读取存档恢复日志：' + error.message))
            resolve(emptyJournal())
          }
        }
        request.onerror = function () {
          resolve(emptyJournal())
        }
      })
    }

    function readJournal() {
      if (storage.useIndexedDB && storage.db) return readPendingJournal()
      return Promise.resolve(readLocalJournal())
    }

    var journal = emptyJournal()

    function journalHasWork(value) {
      return Boolean(value.reset || value.operations.length)
    }

    function refreshJournal() {
      return readJournal().then(function (persisted) {
        if (persisted.revision >= journal.revision) journal = persisted
        return journal
      })
    }

    function publishJournalState() {
      var root = ownerDocument && ownerDocument.documentElement
      if (!root) return
      root.setAttribute('data-dc-storage-pending', String(journal.operations.length + (journal.reset ? 1 : 0)))
    }

    function writeJournal(value, restoreOnFailure) {
      var previous = journal
      journal = value ? cloneJournal(value) : journal
      publishJournalState()
      if (storage.useIndexedDB && storage.db) {
        return writePendingJournal().then(
          function () { return true },
          function (error) {
            if (restoreOnFailure) journal = previous
            reportError(new Error('无法写入本地存档恢复日志：' + String(error && error.message || error)))
            return false
          },
        )
      }
      try {
        target.localStorage.setItem(JOURNAL_KEY, JSON.stringify(journal))
        return Promise.resolve(true)
      } catch (error) {
        if (restoreOnFailure) journal = previous
        reportError(new Error('无法写入本地存档恢复日志：' + String(error && error.message || error)))
        return Promise.resolve(false)
      }
    }

    function replaceJournal(value) {
      return writeJournal(value, true)
    }

    function persistJournal() {
      return writeJournal(null, false)
    }

    function writePendingJournal() {
      return new Promise(function (resolve, reject) {
        var transaction
        try {
          transaction = storage.db.transaction(PENDING_STORE, 'readwrite')
        } catch (error) {
          reject(error)
          return
        }
        var store = transaction.objectStore(PENDING_STORE)
        store.put(cloneJournal(journal), PENDING_JOURNAL_KEY)
        transaction.oncomplete = function () { resolve() }
        transaction.onerror = function () { reject(transaction.error || new Error('存档恢复日志写入失败')) }
        transaction.onabort = transaction.onerror
      })
    }

    async function recordOperations(entries, removedKeys, reset) {
      await refreshJournal()
      var next = cloneJournal(journal)
      next.revision++
      if (reset) {
        next.reset = true
        next.operations = []
      }
      ;(removedKeys || []).forEach(function (key) {
        var normalizedKey = String(key)
        var existing = next.operations.findIndex(function (item) { return item.key === normalizedKey })
        var operation = { key: normalizedKey, type: 'remove' }
        if (existing === -1) next.operations.push(operation)
        else next.operations[existing] = operation
      })
      Object.keys(entries || {}).forEach(function (key) {
        var existing = next.operations.findIndex(function (item) { return item.key === key })
        var operation = { key: key, type: 'set', value: String(entries[key]) }
        if (existing === -1) next.operations.push(operation)
        else next.operations[existing] = operation
      })
      if (!await replaceJournal(next)) {
        throw new Error('无法写入本地存档恢复日志；本次写入已中止')
      }
      return cloneJournal(next)
    }

    var journalChain = Promise.resolve()

    function enqueueRecord(entries, removedKeys, reset) {
      var result = (storage.ready || Promise.reject(new Error('存档存储尚未就绪'))).then(function () {
        return recordOperations(entries, removedKeys, reset)
      })
      journalChain = result.then(function () {}, function () {})
      return result
    }

    function mergeRecovery(entries, fallback, value) {
      var result = value.reset ? {} : cloneEntries(entries)
      Object.keys(fallback || {}).forEach(function (key) { result[key] = String(fallback[key]) })
      value.operations.forEach(function (operation) {
        if (operation.type === 'set') result[operation.key] = operation.value
        else delete result[operation.key]
      })
      return result
    }

    function clearCommittedJournal(snapshot) {
      return refreshJournal().then(function () {
        if (journal.revision !== snapshot.revision) return false
        journal = emptyJournal(snapshot.revision)
        return persistJournal()
      })
    }

    // Clears the pending journal inside a readwrite transaction only when it
    // still matches the flushed revision, so a newer in-flight record is never
    // erased by an older commit. Read failures leave the journal untouched; the
    // committed watermark gates any stale replay on the next boot.
    function clearPendingInTransaction(pending, snapshot) {
      var request = pending.get(PENDING_JOURNAL_KEY)
      request.onsuccess = function (event) {
        var current = event.target.result
        if (!current || current.revision === snapshot.revision) {
          pending.put(emptyJournal(snapshot.revision), PENDING_JOURNAL_KEY)
        }
      }
    }

    function discardFallbackSets(snapshot) {
      return refreshJournal().then(function () {
        if (journal.revision !== snapshot.revision) return
        if (!journal.operations.some(function (operation) { return operation.type === 'set' })) return
        var next = cloneJournal(journal)
        next.operations = next.operations.filter(function (operation) { return operation.type === 'remove' })
        next.revision++
        return replaceJournal(next)
      })
    }

    function safeLocalGet(key) {
      try { return target.localStorage.getItem(LOCAL_PREFIX + key) } catch (error) { return null }
    }

    function safeLocalSet(key, value) {
      try { target.localStorage.setItem(LOCAL_PREFIX + key, value) } catch (error) {}
    }

    function localSet(key, value) {
      target.localStorage.setItem(LOCAL_PREFIX + key, value)
    }

    function safeLocalRemove(key) {
      try { target.localStorage.removeItem(LOCAL_PREFIX + key) } catch (error) {}
    }

    function readLocalEntries() {
      var entries = {}
      try {
        for (var index = 0; index < target.localStorage.length; index++) {
          var storageKey = target.localStorage.key(index)
          if (!storageKey || storageKey === JOURNAL_KEY || storageKey.indexOf(LOCAL_PREFIX) !== 0) continue
          var key = storageKey.slice(LOCAL_PREFIX.length)
          var value = target.localStorage.getItem(storageKey)
          if (value !== null) entries[key] = value
        }
      } catch (error) {}
      return entries
    }

    function clearLocalEntries(entries) {
      Object.keys(entries || readLocalEntries()).forEach(safeLocalRemove)
    }

    function removeLocalJournalKey() {
      try { target.localStorage.removeItem(JOURNAL_KEY) } catch (error) {}
    }

    function cloneEntries(entries) {
      var clone = {}
      Object.keys(entries || {}).forEach(function (key) { clone[key] = String(entries[key]) })
      return clone
    }

    function estimateBytes(value) {
      var text = String(value)
      try {
        return target.unescape(encodeURIComponent(text)).length
      } catch (error) {
        return text.length
      }
    }

    function publishBudgetState(budget) {
      var root = ownerDocument && ownerDocument.documentElement
      if (!root) return
      if (!budget) {
        root.setAttribute('data-dc-storage-quota', 'unavailable')
        root.removeAttribute('data-dc-storage-usage')
        root.removeAttribute('data-dc-storage-ratio')
        root.removeAttribute('data-dc-storage-pressure')
        return
      }
      root.setAttribute('data-dc-storage-quota', String(budget.quota))
      root.setAttribute('data-dc-storage-usage', String(budget.usage))
      root.setAttribute('data-dc-storage-ratio', String(budget.ratio))
      root.setAttribute('data-dc-storage-pressure', budget.pressure)
    }

    function refreshBudget() {
      var storageManager = target.navigator && target.navigator.storage
      if (!storageManager || typeof storageManager.estimate !== 'function') {
        storage.budgetInfo = null
        publishBudgetState(null)
        return Promise.resolve(null)
      }
      return Promise.resolve(storageManager.estimate()).then(function (result) {
        var usage = Number(result && result.usage) || 0
        var quota = Number(result && result.quota) || 0
        var ratio = quota > 0 ? usage / quota : 0
        var pressure = ratio >= PRESSURE_HARD_RATIO ? 'critical' : ratio >= PRESSURE_WARN_RATIO ? 'warning' : 'ok'
        storage.budgetInfo = { pressure: pressure, quota: quota, ratio: ratio, usage: usage }
        publishBudgetState(storage.budgetInfo)
        return storage.budgetInfo
      }).catch(function () {
        storage.budgetInfo = null
        publishBudgetState(null)
        return null
      })
    }

    function requestPersistence() {
      var storageManager = target.navigator && target.navigator.storage
      if (!storageManager || typeof storageManager.persist !== 'function') {
        storage.persistent = false
        return Promise.resolve(false)
      }
      return Promise.resolve(storageManager.persist()).then(function (granted) {
        storage.persistent = Boolean(granted)
        var root = ownerDocument && ownerDocument.documentElement
        if (root) root.setAttribute('data-dc-storage-persistent', String(storage.persistent))
        return storage.persistent
      }).catch(function () {
        storage.persistent = false
        return false
      })
    }

    function assertWritable(additionalBytes, replacesAll) {
      var budget = storage.budgetInfo
      if (!budget || !budget.quota || additionalBytes <= 0) return
      var projected = replacesAll ? additionalBytes : budget.usage + additionalBytes
      if (projected >= budget.quota * PRESSURE_HARD_RATIO) {
        throw new Error('浏览器存储空间不足：预计写入 ' + additionalBytes + ' 字节后占用 ' + Math.round(projected / 1024 / 1024 * 100) / 100 + ' MB / ' + Math.round(budget.quota / 1024 / 1024 * 100) / 100 + ' MB，已超过安全上限，请先导出并清理存档')
      }
    }

    var storage = {
      budgetInfo: null,
      cache: {},
      committedRevision: 0,
      db: null,
      epoch: sessionEpoch,
      persistent: false,
      closePromise: null,
      flushChain: Promise.resolve(),
      ready: null,
      flushTimer: null,
      useIndexedDB: Boolean(target.indexedDB),

      budget: function () {
        return this.budgetInfo
      },

      refreshBudget: refreshBudget,

      loadLocalFallback: function () {
        var entries = readLocalEntries()
        this.cache = mergeRecovery(this.cache, entries, journal)
      },

      migrateLocalFallback: function () {
        var that = this
        return refreshJournal().then(function () {
          var entries = readLocalEntries()
          var snapshot = cloneJournal(journal)
          var keys = Object.keys(entries)
          var replayJournal = journalHasWork(snapshot) && snapshot.revision > that.committedRevision
          var recovery = replayJournal ? snapshot : emptyJournal(snapshot.revision)
          if ((!keys.length && !replayJournal) || !that.db) {
            if (!replayJournal && journalHasWork(snapshot)) {
              return clearCommittedJournal(snapshot).catch(function () {})
            }
            return
          }

          that.cache = mergeRecovery(that.cache, entries, recovery)

          return new Promise(function (resolve, reject) {
            var transaction = that.db.transaction([STORE_NAME, PENDING_STORE, META_STORE], 'readwrite')
            var store = transaction.objectStore(STORE_NAME)
            var pending = transaction.objectStore(PENDING_STORE)
            var meta = transaction.objectStore(META_STORE)
            if (recovery.reset) store.clear()
            keys.forEach(function (key) { store.put(entries[key], key) })
            recovery.operations.forEach(function (operation) {
              if (operation.type === 'set') store.put(operation.value, operation.key)
              else store.delete(operation.key)
            })
            clearPendingInTransaction(pending, snapshot)
            if (replayJournal) meta.put({ revision: snapshot.revision }, META_WATERMARK_KEY)
            var settled = false
            function fail() {
              if (settled) return
              settled = true
              reject(transaction.error || new Error('Failed to migrate local save data to IndexedDB'))
            }
            transaction.oncomplete = function () {
              if (settled) return
              settled = true
              if (journal.revision === snapshot.revision) journal = emptyJournal(snapshot.revision)
              publishJournalState()
              if (replayJournal && snapshot.revision > that.committedRevision) that.committedRevision = snapshot.revision
              clearLocalEntries(entries)
              refreshBudget().catch(function () {})
              resolve()
            }
            transaction.onerror = fail
            transaction.onabort = fail
          })
        })
      },

      init: function () {
        if (this.ready) return this.ready
        var that = this
        this.ready = new Promise(function (resolve) {
          if (!that.useIndexedDB) {
            journal = readLocalJournal()
            that.loadLocalFallback()
            refreshBudget().then(function () {
              if (requestPersistenceOnInit) requestPersistence()
              resolve(false)
            })
            return
          }

          var request
          try {
            request = target.indexedDB.open(DB_NAME, VERSION)
          } catch (error) {
            that.useIndexedDB = false
            that.loadLocalFallback()
            reportError(error)
            resolve(false)
            return
          }

          request.onupgradeneeded = function (event) {
            var db = event.target.result
            if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME)
            if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE)
            if (!db.objectStoreNames.contains(PENDING_STORE)) db.createObjectStore(PENDING_STORE)
          }
          request.onerror = function () {
            that.useIndexedDB = false
            that.loadLocalFallback()
            reportError(request.error || new Error('IndexedDB could not be opened'))
            resolve(false)
          }
          request.onsuccess = function () {
            var database = request.result
            that.db = database
            database.onversionchange = function () {
              database.close()
              if (that.db === database) that.db = null
            }
            var transaction = that.db.transaction(STORE_NAME, 'readonly')
            var cursorRequest = transaction.objectStore(STORE_NAME).openCursor()
            cursorRequest.onsuccess = function (event) {
              var cursor = event.target.result
              if (cursor) {
                that.cache[cursor.key] = cursor.value
                cursor.continue()
              }
            }
            transaction.oncomplete = function () {
              readMetaAndJournal()
            }
            transaction.onerror = function () {
              that.useIndexedDB = false
              that.loadLocalFallback()
              reportError(transaction.error || new Error('IndexedDB saves could not be read'))
              resolve(false)
            }
          }

          function readMetaAndJournal() {
            var metaTransaction
            try {
              metaTransaction = that.db.transaction(META_STORE, 'readonly')
            } catch (error) {
              readPendingAndFinish()
              return
            }
            var metaRequest = metaTransaction.objectStore(META_STORE).get(META_WATERMARK_KEY)
            function continueBoot() {
              readPendingAndFinish()
            }
            metaRequest.onsuccess = function (event) {
              var value = event.target.result
              that.committedRevision = value && Number.isSafeInteger(value.revision) && value.revision >= 0 ? value.revision : 0
              continueBoot()
            }
            metaRequest.onerror = function () {
              that.committedRevision = 0
              continueBoot()
            }
          }

          function readPendingAndFinish() {
            var legacy = readLocalJournal()
            readJournal().then(function (recovered) {
              var chosen = legacy.revision > recovered.revision ? legacy : recovered
              journal = cloneJournal(chosen)
              var persistLegacy = chosen === legacy && (journalHasWork(chosen) || chosen.revision > 0)
              return persistLegacy ? writeJournal(journal) : Promise.resolve(true)
            }).then(function () {
              removeLocalJournalKey()
              return that.migrateLocalFallback()
            }).then(
              function () {
                return refreshBudget().then(function () {
                  if (requestPersistenceOnInit) requestPersistence()
                  resolve(true)
                })
              },
              function (error) { reportError(error); resolve(true) },
            )
          }

        })
        return this.ready
      },

      getItem: function (key) {
        if (Object.prototype.hasOwnProperty.call(this.cache, key)) return this.cache[key]
        for (var index = journal.operations.length - 1; index >= 0; index--) {
          if (journal.operations[index].key !== String(key)) continue
          return journal.operations[index].type === 'set' ? journal.operations[index].value : null
        }
        if (journal.reset) return null
        var fallback = safeLocalGet(key)
        return fallback === null ? null : fallback
      },

      setItem: function (key, value) {
        var that = this
        var normalizedKey = String(key)
        var normalizedValue = String(value)
        var hadPrevious = Object.prototype.hasOwnProperty.call(this.cache, normalizedKey)
        var previousValue = hadPrevious ? this.cache[normalizedKey] : null
        this.cache[normalizedKey] = normalizedValue
        if (this.useIndexedDB) {
          var entries = {}
          entries[normalizedKey] = normalizedValue
          enqueueRecord(entries, [], false).catch(function () {
            if (hadPrevious) that.cache[normalizedKey] = previousValue
            else delete that.cache[normalizedKey]
          })
          this.scheduleFlush()
        } else {
          try { localSet(normalizedKey, normalizedValue) } catch (error) { reportError(error) }
          refreshJournal().then(function () {
            var existing = journal.operations.findIndex(function (operation) { return operation.key === normalizedKey })
            if (existing === -1) return
            var next = cloneJournal(journal)
            next.operations.splice(existing, 1)
            next.revision++
            return replaceJournal(next)
          }).catch(function () {})
        }
      },

      removeItem: function (key) {
        var that = this
        var normalizedKey = String(key)
        var hadPrevious = Object.prototype.hasOwnProperty.call(this.cache, normalizedKey)
        var previousValue = hadPrevious ? this.cache[normalizedKey] : null
        delete this.cache[normalizedKey]
        if (this.useIndexedDB) {
          enqueueRecord({}, [normalizedKey], false).catch(function () {
            if (hadPrevious) that.cache[normalizedKey] = previousValue
          })
          this.scheduleFlush()
        } else {
          try { target.localStorage.removeItem(LOCAL_PREFIX + normalizedKey) } catch (error) { reportError(error) }
          enqueueRecord({}, [normalizedKey], false).catch(function () {})
        }
      },

      clear: function () {
        var that = this
        return this.replaceEntries({}).catch(function (error) {
          reportError(error)
        })
      },

      readEntries: function () {
        var that = this
        return this.flush().then(function () { return that.ready }).then(function () {
          if (!that.useIndexedDB || !that.db) {
            that.cache = mergeRecovery({}, readLocalEntries(), journal)
            return cloneEntries(that.cache)
          }
          return new Promise(function (resolve, reject) {
            var entries = {}
            var transaction = that.db.transaction(STORE_NAME, 'readonly')
            var request = transaction.objectStore(STORE_NAME).openCursor()
            request.onsuccess = function (event) {
              var cursor = event.target.result
              if (!cursor) return
              entries[String(cursor.key)] = String(cursor.value)
              cursor.continue()
            }
            transaction.oncomplete = function () {
              var fallback = readLocalEntries()
              that.cache = mergeRecovery(entries, fallback, journal)
              resolve(cloneEntries(that.cache))
            }
            transaction.onerror = function () {
              reject(transaction.error || new Error('IndexedDB saves could not be read'))
            }
            transaction.onabort = transaction.onerror
          })
        }).catch(function (error) {
          reportError(error)
          throw error
        })
      },

      replaceEntries: function (entries) {
        var nextEntries = cloneEntries(entries)
        var that = this
        if (this.flushTimer) {
          target.clearTimeout(this.flushTimer)
          this.flushTimer = null
        }

        return this.flush().then(function () { return that.ready }).then(function () {
          var previousCache = cloneEntries(that.cache)
          var previousLocal = readLocalEntries()
          var previousJournal = cloneJournal(journal)
          var incomingBytes = 0
          Object.keys(nextEntries).forEach(function (key) { incomingBytes += estimateBytes(nextEntries[key]) })
          assertWritable(incomingBytes, true)
          return enqueueRecord(nextEntries, [], true).then(function (snapshot) {
            that.cache = cloneEntries(nextEntries)

            if (!that.useIndexedDB || !that.db) {
              try {
                clearLocalEntries()
                Object.keys(nextEntries).forEach(function (key) { localSet(key, nextEntries[key]) })
                return
              } catch (error) {
                clearLocalEntries()
                Object.keys(previousLocal).forEach(function (key) {
                  try { localSet(key, previousLocal[key]) } catch (restoreError) {}
                })
                that.cache = previousCache
                replaceJournal(previousJournal).catch(function () {})
                throw error
              }
            }

            return new Promise(function (resolve, reject) {
              var transaction = that.db.transaction([STORE_NAME, PENDING_STORE, META_STORE], 'readwrite')
              var store = transaction.objectStore(STORE_NAME)
              var pending = transaction.objectStore(PENDING_STORE)
              var meta = transaction.objectStore(META_STORE)
              store.clear()
              Object.keys(nextEntries).forEach(function (key) { store.put(nextEntries[key], key) })
              clearPendingInTransaction(pending, snapshot)
              if (snapshot.revision > that.committedRevision) meta.put({ revision: snapshot.revision }, META_WATERMARK_KEY)
              var settled = false
              function fail() {
                if (settled) return
                settled = true
                that.cache = previousCache
                replaceJournal(previousJournal).catch(function () {}).then(function () {
                  reject(transaction.error || new Error('IndexedDB saves could not be replaced'))
                })
              }
              transaction.oncomplete = function () {
                if (settled) return
                settled = true
                if (journal.revision === snapshot.revision) journal = emptyJournal(snapshot.revision)
                publishJournalState()
                if (snapshot.revision > that.committedRevision) that.committedRevision = snapshot.revision
                clearLocalEntries()
                refreshBudget().catch(function () {})
                resolve()
              }
              transaction.onerror = fail
              transaction.onabort = fail
            })
          })
        }).catch(function (error) {
          reportError(error)
          throw error
        })
      },

      updateEntries: function (entries) {
        var updates = cloneEntries(entries)
        var keys = Object.keys(updates)
        var that = this

        return this.flush().then(function () { return that.ready }).then(function () {
          var previousCache = cloneEntries(that.cache)
          var previousLocal = readLocalEntries()
          var previousJournal = cloneJournal(journal)
          var incomingBytes = 0
          keys.forEach(function (key) { incomingBytes += estimateBytes(updates[key]) })
          assertWritable(incomingBytes, false)
          return enqueueRecord(updates, [], false).then(function (snapshot) {
            keys.forEach(function (key) { that.cache[key] = updates[key] })

            if (!that.useIndexedDB || !that.db) {
              try {
                keys.forEach(function (key) { localSet(key, updates[key]) })
                return discardFallbackSets(snapshot)
              } catch (error) {
                keys.forEach(function (key) {
                  if (Object.prototype.hasOwnProperty.call(previousLocal, key)) {
                    try { localSet(key, previousLocal[key]) } catch (restoreError) {}
                  } else safeLocalRemove(key)
                })
                that.cache = previousCache
                replaceJournal(previousJournal).catch(function () {})
                throw error
              }
            }

            return new Promise(function (resolve, reject) {
              var transaction = that.db.transaction([STORE_NAME, PENDING_STORE, META_STORE], 'readwrite')
              var store = transaction.objectStore(STORE_NAME)
              var pending = transaction.objectStore(PENDING_STORE)
              var meta = transaction.objectStore(META_STORE)
              keys.forEach(function (key) { store.put(updates[key], key) })
              clearPendingInTransaction(pending, snapshot)
              if (snapshot.revision > that.committedRevision) meta.put({ revision: snapshot.revision }, META_WATERMARK_KEY)
              var settled = false
              function fail() {
                if (settled) return
                settled = true
                that.cache = previousCache
                replaceJournal(previousJournal).catch(function () {}).then(function () {
                  reject(transaction.error || new Error('IndexedDB saves could not be updated'))
                })
              }
              transaction.oncomplete = function () {
                if (settled) return
                settled = true
                if (journal.revision === snapshot.revision) journal = emptyJournal(snapshot.revision)
                publishJournalState()
                if (snapshot.revision > that.committedRevision) that.committedRevision = snapshot.revision
                keys.forEach(safeLocalRemove)
                refreshBudget().catch(function () {})
                resolve()
              }
              transaction.onerror = fail
              transaction.onabort = fail
            })
          })
        }).catch(function (error) {
          reportError(error)
          throw error
        })
      },

      removeEntries: function (keys) {
        var normalizedKeys = Array.from(new Set((keys || []).map(String)))
        var that = this

        return this.flush().then(function () { return that.ready }).then(function () {
          var previousCache = cloneEntries(that.cache)
          var previousLocal = readLocalEntries()
          var previousJournal = cloneJournal(journal)
          return enqueueRecord({}, normalizedKeys, false).then(function (snapshot) {
            normalizedKeys.forEach(function (key) { delete that.cache[key] })

            if (!that.useIndexedDB || !that.db) {
              try {
                normalizedKeys.forEach(function (key) { target.localStorage.removeItem(LOCAL_PREFIX + key) })
                return
              } catch (error) {
                normalizedKeys.forEach(function (key) {
                  if (Object.prototype.hasOwnProperty.call(previousLocal, key)) {
                    try { localSet(key, previousLocal[key]) } catch (restoreError) {}
                  }
                })
                that.cache = previousCache
                replaceJournal(previousJournal).catch(function () {})
                throw error
              }
            }

            return new Promise(function (resolve, reject) {
              var transaction = that.db.transaction([STORE_NAME, PENDING_STORE, META_STORE], 'readwrite')
              var store = transaction.objectStore(STORE_NAME)
              var pending = transaction.objectStore(PENDING_STORE)
              var meta = transaction.objectStore(META_STORE)
              normalizedKeys.forEach(function (key) { store.delete(key) })
              clearPendingInTransaction(pending, snapshot)
              if (snapshot.revision > that.committedRevision) meta.put({ revision: snapshot.revision }, META_WATERMARK_KEY)
              var settled = false
              function fail() {
                if (settled) return
                settled = true
                that.cache = previousCache
                replaceJournal(previousJournal).catch(function () {}).then(function () {
                  reject(transaction.error || new Error('IndexedDB saves could not be removed'))
                })
              }
              transaction.oncomplete = function () {
                if (settled) return
                settled = true
                if (journal.revision === snapshot.revision) journal = emptyJournal(snapshot.revision)
                publishJournalState()
                if (snapshot.revision > that.committedRevision) that.committedRevision = snapshot.revision
                normalizedKeys.forEach(safeLocalRemove)
                refreshBudget().catch(function () {})
                resolve()
              }
              transaction.onerror = fail
              transaction.onabort = fail
            })
          })
        }).catch(function (error) {
          reportError(error)
          throw error
        })
      },

      scheduleFlush: function () {
        if (this.flushTimer) return
        var that = this
        this.flushTimer = target.setTimeout(function () {
          that.flushTimer = null
          that.flush().catch(function () {})
        }, 60)
      },

      flushPending: function () {
        var that = this
        return journalChain.then(function () { return that.ready }).then(function () {
          return refreshJournal()
        }).then(function () {
          var snapshot = cloneJournal(journal)
          if (!journalHasWork(snapshot)) return
          if (!that.useIndexedDB || !that.db) {
            snapshot.operations.forEach(function (operation) {
              if (operation.type === 'set') localSet(operation.key, operation.value)
              else target.localStorage.removeItem(LOCAL_PREFIX + operation.key)
            })
            that.cache = mergeRecovery({}, readLocalEntries(), snapshot)
            return discardFallbackSets(snapshot)
          }
          return new Promise(function (resolve, reject) {
            var transaction = that.db.transaction([STORE_NAME, PENDING_STORE, META_STORE], 'readwrite')
            var store = transaction.objectStore(STORE_NAME)
            var pending = transaction.objectStore(PENDING_STORE)
            var meta = transaction.objectStore(META_STORE)
            if (snapshot.reset) store.clear()
            snapshot.operations.forEach(function (operation) {
              if (operation.type === 'set') store.put(operation.value, operation.key)
              else store.delete(operation.key)
            })
            clearPendingInTransaction(pending, snapshot)
            if (snapshot.revision > that.committedRevision) meta.put({ revision: snapshot.revision }, META_WATERMARK_KEY)
            var settled = false
            function fail() {
              if (settled) return
              settled = true
              reject(transaction.error || new Error('IndexedDB save transaction failed'))
            }
              transaction.oncomplete = function () {
                if (settled) return
                settled = true
                if (journal.revision === snapshot.revision) journal = emptyJournal(snapshot.revision)
                publishJournalState()
                if (snapshot.revision > that.committedRevision) that.committedRevision = snapshot.revision
                var root = ownerDocument && ownerDocument.documentElement
                if (root) root.removeAttribute('data-dc-storage-error')
                if (snapshot.reset) clearLocalEntries()
                else snapshot.operations.forEach(function (operation) { safeLocalRemove(operation.key) })
                if (journalHasWork(journal)) that.scheduleFlush()
                refreshBudget().catch(function () {})
                resolve()
              }
            transaction.onerror = fail
            transaction.onabort = fail
          })
        }).catch(function (error) {
          reportError(error)
          throw error
        })
      },

      flush: function () {
        if (this.flushTimer) {
          target.clearTimeout(this.flushTimer)
          this.flushTimer = null
        }
        var that = this
        function run() { return that.flushPending() }
        this.flushChain = this.flushChain.then(run, run)
        return this.flushChain
      },

      close: function () {
        if (this.closePromise) return this.closePromise
        var that = this
        function closeDatabase() {
          var database = that.db
          that.db = null
          if (database) database.close()
        }
        this.closePromise = Promise.resolve(this.ready).then(function () {
          return that.flush()
        }).then(function () {
          closeDatabase()
        }, function (error) {
          closeDatabase()
          throw error
        })
        return this.closePromise
      },
    }

    publishJournalState()
    storage.init()
    target.addEventListener('pagehide', function () { storage.close().catch(function () {}) }, { once: true })
    ownerDocument.addEventListener('visibilitychange', function () {
      if (ownerDocument.visibilityState === 'hidden') storage.flush().catch(function () {})
    })
    return storage
  }

  DCWeb.BrowserSaveStore = {
    create: create,
    databaseName: DB_NAME,
    journalKey: JOURNAL_KEY,
    metaKey: META_WATERMARK_KEY,
    metaStore: META_STORE,
    pendingJournalKey: PENDING_JOURNAL_KEY,
    pendingStore: PENDING_STORE,
    storeName: STORE_NAME,
  }
})(window)
