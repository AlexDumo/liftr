import { isRedirect } from '@tanstack/react-router'
import {
  addSet,
  completeWorkout,
  removeExerciseFromWorkout,
  removeSet,
  updateExerciseCardioPref,
  updateExerciseWeightPref,
  updateSet,
} from '#/lib/workout.functions'
import {
  createClientId,
  isNetworkError,
  timeoutSignal,
} from '#/lib/offline/network'
import { appendOp, applyOpToCached } from '#/lib/offline/ops'
import type { OutboxEntry, OutboxOp } from '#/lib/offline/ops'
import { readJson, updateCachedEntries, writeJson } from '#/lib/offline/storage'

/**
 * Durable queue of workout changes. Changes are saved on the device first and
 * sent to the server one at a time, in order, whenever a connection is
 * available. A change the server keeps rejecting is dropped after a few tries
 * so it can't block everything queued behind it.
 */

const QUEUE_KEY = 'outbox'
const FAILED_KEY = 'outbox:failed'
const SEND_TIMEOUT_MS = 15_000
const RETRY_INTERVAL_MS = 20_000
const MAX_ATTEMPTS = 5

export type SyncStatus = {
  /** Changes saved on this device that the server hasn't confirmed yet. */
  pending: number
  syncing: boolean
  /** Changes the server rejected and that were given up on. */
  failed: number
  online: boolean
  needsSignIn: boolean
}

const SERVER_STATUS: SyncStatus = {
  pending: 0,
  syncing: false,
  failed: 0,
  online: true,
  needsSignIn: false,
}

let status = SERVER_STATUS
let inFlightId: string | null = null
let flushing: Promise<void> | null = null
let needsSignIn = false
/** The last send failed to reach the server, even if the browser says online. */
let unreachable = false
let retryTimer: number | undefined
const listeners = new Set<() => void>()

function readQueue(): OutboxEntry[] {
  return readJson<OutboxEntry[]>(QUEUE_KEY) ?? []
}

function readFailedCount(): number {
  return readJson<number>(FAILED_KEY) ?? 0
}

function refreshStatus() {
  const pending = readQueue().length
  status = {
    pending,
    syncing: flushing !== null,
    failed: readFailedCount(),
    online: navigator.onLine && !unreachable,
    needsSignIn: needsSignIn && pending > 0,
  }
  for (const listener of listeners) listener()

  if (pending > 0 && retryTimer === undefined) {
    retryTimer = window.setInterval(() => void flushOutbox(), RETRY_INTERVAL_MS)
  } else if (pending === 0 && retryTimer !== undefined) {
    window.clearInterval(retryTimer)
    retryTimer = undefined
  }
}

export function subscribeSyncStatus(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getSyncStatus() {
  return status
}

export function getServerSyncStatus() {
  return SERVER_STATUS
}

/** Ops not yet confirmed by the server, oldest first. */
export function pendingOps(): OutboxOp[] {
  if (typeof window === 'undefined') return []
  return readQueue().map((entry) => entry.op)
}

/**
 * Saves a change on this device and starts sending it. Throws only if the
 * device itself can't store it.
 */
export function enqueue(op: OutboxOp) {
  const entry: OutboxEntry = { id: createClientId(), op, attempts: 0 }
  if (!writeJson(QUEUE_KEY, appendOp(readQueue(), entry, inFlightId))) {
    throw new Error('Could not save the change on this device')
  }
  // Keep saved page copies current, so they stay right after the outbox
  // drains even if they aren't re-fetched before the next offline visit.
  updateCachedEntries((key, data) => applyOpToCached(key, data, op))
  refreshStatus()
  void flushOutbox()
}

export function dismissFailed() {
  writeJson(FAILED_KEY, 0)
  refreshStatus()
}

function send(op: OutboxOp, signal: AbortSignal): Promise<unknown> {
  switch (op.kind) {
    case 'updateSet':
      return updateSet({ data: op.data, signal })
    case 'addSet':
      return addSet({ data: op.data, signal })
    case 'removeSet':
      return removeSet({ data: op.data, signal })
    case 'updateWeightPref':
      return updateExerciseWeightPref({ data: op.data, signal })
    case 'updateCardioPref':
      return updateExerciseCardioPref({ data: op.data, signal })
    case 'removeExercise':
      return removeExerciseFromWorkout({ data: op.data, signal })
    case 'completeWorkout':
      return completeWorkout({
        data: {
          workoutId: op.data.workoutId,
          completedAt: op.data.completedAt,
        },
        signal,
      })
  }
}

function removeEntry(id: string) {
  writeJson(
    QUEUE_KEY,
    readQueue().filter((entry) => entry.id !== id),
  )
}

async function drain() {
  for (;;) {
    if (!navigator.onLine) return
    const entry = readQueue().at(0)
    if (!entry) return

    inFlightId = entry.id
    try {
      await send(entry.op, timeoutSignal(SEND_TIMEOUT_MS))
      needsSignIn = false
      unreachable = false
      removeEntry(entry.id)
    } catch (error) {
      if (isRedirect(error)) {
        // Session expired; keep everything until the user signs back in.
        needsSignIn = true
        return
      }
      unreachable = false
      if (isNetworkError(error)) {
        unreachable = true
        return
      }

      console.error('Offline change rejected by server', entry.op, error)
      const attempts = entry.attempts + 1
      if (attempts >= MAX_ATTEMPTS) {
        removeEntry(entry.id)
        writeJson(FAILED_KEY, readFailedCount() + 1)
        continue
      }
      writeJson(
        QUEUE_KEY,
        readQueue().map((item) =>
          item.id === entry.id ? { ...item, attempts } : item,
        ),
      )
      return
    } finally {
      inFlightId = null
      refreshStatus()
    }
  }
}

/** Sends queued changes. Concurrent calls share one run. */
export function flushOutbox(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve()
  if (!flushing) {
    flushing = drain().finally(() => {
      flushing = null
      refreshStatus()
    })
    refreshStatus()
  }
  return flushing
}

let started = false

/** Wires up automatic syncing. Safe to call more than once. */
export function startOutbox() {
  if (started || typeof window === 'undefined') return
  started = true

  window.addEventListener('online', () => void flushOutbox())
  window.addEventListener('offline', refreshStatus)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void flushOutbox()
  })
  window.addEventListener('storage', (event) => {
    if (event.key?.startsWith('liftr:outbox')) refreshStatus()
  })

  refreshStatus()
  void flushOutbox()
}
