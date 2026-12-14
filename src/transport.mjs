import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { EnvHttpProxyAgent } from 'undici'

// Finder-launched apps may have macOS network settings but no shell proxy environment.
// Follow only an enabled loopback HTTPS proxy, scoped to this plugin. Never change global fetch.
async function localSystemProxy() {
  if (process.platform !== 'darwin' || Object.entries(process.env).some(
    ([k, v]) => /^(https?|all)_proxy$/i.test(k) && v)) return
  const { stdout } = await promisify(execFile)('/usr/sbin/scutil', ['--proxy'], { timeout: 3000 })
  if (!/^\s*HTTPSEnable\s*:\s*1\s*$/m.test(stdout) ||
      !/^\s*HTTPSProxy\s*:\s*127\.0\.0\.1\s*$/m.test(stdout)) return
  const port = Number(stdout.match(/^\s*HTTPSPort\s*:\s*(\d+)\s*$/m)?.[1])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return
  return new EnvHttpProxyAgent({ httpsProxy: 'http://127.0.0.1:' + port, allowH2: false })
}

export function createTransport() {
  let pending, expires = 0
  return {
    async fetcher(url, init) {
      if (Date.now() >= expires) {
        expires = Date.now() + 60_000
        void pending?.then(agent => agent?.close()).catch(() => {})
        pending = localSystemProxy()
      }
      const dispatcher = await pending
      return fetch(url, dispatcher ? { ...init, dispatcher } : init)
    },
    async close() {
      const dispatcher = await pending?.catch(() => undefined)
      await dispatcher?.close()
    },
  }
}
