/* global PRECACHE, VERSION */
// Liftr service worker. The build prepends `PRECACHE` (every client bundle
// file) and `VERSION` (a hash of that list); see ./vite-plugin.ts.
//
// - Bundle files are cached up front, so the app's code is on the device.
// - Page loads go to the network; when it's unreachable or too slow, the app
//   shell is served instead and the client router loads the page from data
//   saved on the device.
// - Server functions and auth are never intercepted.

const ASSET_CACHE = `liftr-assets-${VERSION}`
const SHELL_CACHE = `liftr-shell-${VERSION}`
const SHELL_URL = '/'
const NAVIGATION_TIMEOUT_MS = 4000

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const assets = await caches.open(ASSET_CACHE)
      await assets.addAll(PRECACHE)
      const shell = await caches.open(SHELL_CACHE)
      const response = await fetch(new Request(SHELL_URL, { cache: 'reload' }))
      if (!response.ok)
        throw new Error(`Shell fetch failed: ${response.status}`)
      // Safari refuses to serve a redirected response for a navigation, so
      // store a fresh copy without the redirect flag.
      await shell.put(
        SHELL_URL,
        new Response(await response.blob(), {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        }),
      )
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([ASSET_CACHE, SHELL_CACHE])
      for (const key of await caches.keys()) {
        if (key.startsWith('liftr-') && !keep.has(key)) {
          await caches.delete(key)
        }
      }
      await self.clients.claim()
    })(),
  )
})

async function cachedShell() {
  const shell = await caches.open(SHELL_CACHE)
  return shell.match(SHELL_URL)
}

async function handleNavigation(request) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), NAVIGATION_TIMEOUT_MS)
  try {
    return await fetch(request, { signal: controller.signal })
  } catch (error) {
    const shell = await cachedShell()
    if (shell) return shell
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

async function handleAsset(request) {
  const cache = await caches.open(ASSET_CACHE)
  const cached = await cache.match(request)
  if (cached) return cached
  const response = await fetch(request)
  if (response.ok) await cache.put(request, response.clone())
  return response
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/')) return

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(request))
  } else if (url.pathname.startsWith('/assets/')) {
    event.respondWith(handleAsset(request))
  }
})
