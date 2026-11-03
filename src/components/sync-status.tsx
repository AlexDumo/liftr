import { Link } from '@tanstack/react-router'
import { useEffect, useSyncExternalStore } from 'react'
import {
  dismissFailed,
  getServerSyncStatus,
  getSyncStatus,
  startOutbox,
  subscribeSyncStatus,
} from '#/lib/offline/outbox'
import { pruneCache } from '#/lib/offline/storage'

function changes(count: number) {
  return count === 1 ? '1 change' : `${count} changes`
}

/**
 * Starts background syncing and shows a slim banner while the app is
 * offline or has changes the server hasn't confirmed yet.
 */
export function SyncStatus() {
  const status = useSyncExternalStore(
    subscribeSyncStatus,
    getSyncStatus,
    getServerSyncStatus,
  )

  useEffect(() => {
    pruneCache()
    startOutbox()
    if (import.meta.env.PROD && 'serviceWorker' in navigator) {
      void navigator.serviceWorker.register('/sw.js').catch(() => {})
    }
  }, [])

  let message: React.ReactNode = null
  if (status.failed > 0) {
    message = (
      <>
        {changes(status.failed)} couldn&apos;t be saved.{' '}
        <button
          type="button"
          className="font-semibold underline"
          onClick={dismissFailed}
        >
          Dismiss
        </button>
      </>
    )
  } else if (status.needsSignIn) {
    message = (
      <>
        <Link to="/login" className="font-semibold underline">
          Sign in
        </Link>{' '}
        to sync {changes(status.pending)} saved on this device.
      </>
    )
  } else if (!status.online) {
    message =
      status.pending > 0
        ? `No connection · ${changes(status.pending)} saved on this device`
        : 'No connection'
  } else if (status.pending > 0) {
    message = `Syncing ${changes(status.pending)}…`
  }

  if (!message) return null

  return (
    <div
      role="status"
      className="sticky top-0 z-40 border-b border-[var(--line)] bg-[var(--surface-strong)] px-4 py-1.5 text-center text-xs text-[var(--sea-ink-soft)]"
    >
      {message}
    </div>
  )
}
