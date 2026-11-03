import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Plugin } from 'vite'

/**
 * Emits `/sw.js` into the client build with the list of bundle files to
 * cache for offline use. The worker only registers in production builds.
 */
export function offlineServiceWorker(): Plugin {
  return {
    name: 'liftr-offline-service-worker',
    apply: 'build',
    generateBundle(_options, bundle) {
      if (this.environment.name !== 'client') return

      const precache = Object.keys(bundle)
        .filter(
          (fileName) =>
            fileName.startsWith('assets/') && !fileName.endsWith('.map'),
        )
        .sort()
        .map((fileName) => `/${fileName}`)

      const version = createHash('sha256')
        .update(precache.join('\n'))
        .digest('hex')
        .slice(0, 12)

      const template = readFileSync(new URL('./sw.js', import.meta.url), 'utf8')

      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: `const PRECACHE = ${JSON.stringify(precache)}\nconst VERSION = ${JSON.stringify(version)}\n${template}`,
      })
    },
  }
}
