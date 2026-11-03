/** Thrown when there's no connection and nothing cached to show instead. */
export class OfflineError extends Error {
  constructor() {
    super("You're offline and this page hasn't been saved on this device yet")
    this.name = 'OfflineError'
  }
}

/**
 * True when a request failed because the server couldn't be reached (as
 * opposed to the server answering with an error).
 */
export function isNetworkError(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return true
  if (error instanceof OfflineError) return true
  // fetch() rejects with TypeError when the connection fails.
  if (error instanceof TypeError) return true
  return (
    error instanceof DOMException &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  )
}

/** Message for an action that can't be done offline. */
export function needsConnectionMessage(fallback: string): string {
  return typeof navigator !== 'undefined' && !navigator.onLine
    ? "You're offline. This needs a connection."
    : fallback
}

/** `AbortSignal.timeout` needs iOS 16+; fall back for older Safari. */
export function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms)
  const controller = new AbortController()
  setTimeout(
    () => controller.abort(new DOMException('Timed out', 'TimeoutError')),
    ms,
  )
  return controller.signal
}

/** `crypto.randomUUID` needs iOS 15.4+; fall back for older Safari. */
export function createClientId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
