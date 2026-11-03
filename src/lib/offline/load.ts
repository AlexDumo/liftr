import { getSession } from '#/lib/auth-session'
import { isNetworkError, OfflineError } from '#/lib/offline/network'
import type { OutboxOp } from '#/lib/offline/ops'
import { pendingOps } from '#/lib/offline/outbox'
import { readCache, writeCache } from '#/lib/offline/storage'

/** How long to wait on a slow connection before showing the saved copy. */
const READ_TIMEOUT_MS = 4000

function applyPending<T>(data: T, apply?: (data: T, op: OutboxOp) => T): T {
  if (!apply) return data
  return pendingOps().reduce(apply, data)
}

/** Re-fetches a saved copy in the background, e.g. after a server change. */
export function refreshSavedCopy<T>({
  key,
  fetch,
  apply,
}: {
  key: string
  fetch: () => Promise<T>
  apply?: (data: T, op: OutboxOp) => T
}) {
  if (typeof window === 'undefined' || !navigator.onLine) return
  void fetch()
    .then((fresh) => writeCache(key, applyPending(fresh, apply)))
    .catch(() => {})
}

/**
 * Loader helper: fetches fresh data and saves a copy on the device, or falls
 * back to the saved copy when offline. Changes still waiting in the outbox
 * are layered on top either way.
 */
export async function loadOfflineFirst<T>({
  key,
  fetch,
  apply,
}: {
  key: string
  fetch: () => Promise<T>
  apply?: (data: T, op: OutboxOp) => T
}): Promise<T> {
  if (typeof window === 'undefined') return fetch()

  const cached = readCache<T>(key)

  if (navigator.onLine) {
    // Saved with pending changes applied, so the copy stays right if those
    // changes land on the server after this response was generated.
    const request = fetch().then((fresh) => {
      const withPending = applyPending(fresh, apply)
      writeCache(key, withPending)
      return withPending
    })

    try {
      if (cached === undefined) return await request

      // With a saved copy available, don't leave the user waiting on a weak
      // signal; the request keeps going and refreshes the copy if it lands.
      request.catch(() => {})
      const fresh = await Promise.race([
        request,
        new Promise<undefined>((resolve) =>
          window.setTimeout(() => resolve(undefined), READ_TIMEOUT_MS),
        ),
      ])
      if (fresh !== undefined) return fresh
    } catch (error) {
      if (!isNetworkError(error)) throw error
    }
  }

  if (cached === undefined) throw new OfflineError()
  return applyPending(cached, apply)
}

/**
 * Session check for offline-capable routes. Only the user is kept on the
 * device; the session token stays in its HttpOnly cookie.
 */
export async function loadSessionUser() {
  const session = await loadOfflineFirst({
    key: 'session',
    fetch: async () => {
      const result = await getSession()
      return result?.user ? { user: result.user } : null
    },
  })
  return session?.user ?? null
}
