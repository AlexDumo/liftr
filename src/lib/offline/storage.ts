/**
 * Small localStorage wrapper for offline data. Writes are synchronous, so a
 * queued change survives the tab being killed right after it was entered.
 * Every access is guarded: storage can be unavailable (private mode, quota).
 */

const PREFIX = 'liftr:'
const CACHE_PREFIX = `${PREFIX}cache:`
const CACHE_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 14

const DATE_TAG = '$date'

function replacer(this: Record<string, unknown>, key: string, value: unknown) {
  const raw = this[key]
  return raw instanceof Date ? { [DATE_TAG]: raw.toISOString() } : value
}

function reviver(_key: string, value: unknown) {
  if (
    value !== null &&
    typeof value === 'object' &&
    Object.keys(value).length === 1 &&
    typeof (value as Record<string, unknown>)[DATE_TAG] === 'string'
  ) {
    return new Date((value as Record<string, string>)[DATE_TAG])
  }
  return value
}

export function readJson<T>(key: string): T | undefined {
  try {
    const raw = window.localStorage.getItem(PREFIX + key)
    return raw === null ? undefined : (JSON.parse(raw, reviver) as T)
  } catch {
    return undefined
  }
}

export function writeJson(key: string, value: unknown): boolean {
  try {
    window.localStorage.setItem(PREFIX + key, JSON.stringify(value, replacer))
    return true
  } catch {
    return false
  }
}

type CacheRecord<T> = { savedAt: number; data: T }

export function readCache<T>(key: string): T | undefined {
  return readJson<CacheRecord<T>>(`cache:${key}`)?.data
}

export function writeCache(key: string, data: unknown) {
  const record: CacheRecord<unknown> = { savedAt: Date.now(), data }
  if (!writeJson(`cache:${key}`, record)) {
    // Likely over quota: drop old snapshots and try once more.
    pruneCache(0)
    writeJson(`cache:${key}`, record)
  }
}

/** Rewrites every cached snapshot through `update` (keys without prefix). */
export function updateCachedEntries(
  update: (key: string, data: unknown) => unknown,
) {
  try {
    const storage = window.localStorage
    const keys: string[] = []
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (key?.startsWith(CACHE_PREFIX)) keys.push(key)
    }
    for (const key of keys) {
      const cacheKey = key.slice(CACHE_PREFIX.length)
      const record = readJson<CacheRecord<unknown>>(`cache:${cacheKey}`)
      if (!record) continue
      writeJson(`cache:${cacheKey}`, {
        ...record,
        data: update(cacheKey, record.data),
      })
    }
  } catch {
    // Storage unavailable; the outbox still holds the change.
  }
}

/** Drops cached loader snapshots older than `maxAgeMs`. */
export function pruneCache(maxAgeMs = CACHE_MAX_AGE_MS) {
  try {
    const now = Date.now()
    const storage = window.localStorage
    for (let i = storage.length - 1; i >= 0; i--) {
      const key = storage.key(i)
      if (!key?.startsWith(CACHE_PREFIX)) continue
      const record = readJson<CacheRecord<unknown>>(key.slice(PREFIX.length))
      if (!record || now - record.savedAt >= maxAgeMs) {
        storage.removeItem(key)
      }
    }
  } catch {
    // Storage unavailable; nothing to prune.
  }
}

/** Removes every cached snapshot (not the outbox). Used on sign-out. */
export function clearCache() {
  pruneCache(0)
}
