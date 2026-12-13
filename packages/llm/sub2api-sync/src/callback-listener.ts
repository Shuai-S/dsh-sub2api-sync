/**
 * Loopback callback listener owned by the plugin.
 *
 * Why this exists: the Host's web server is the wrong place to land an OAuth
 * redirect. Its admission layer (`dsh-client-connection` →
 * `isTrustedApiRequest`) refuses every `Sec-Fetch-Site: cross-site` request
 * outright, and the provider's panel hands the browser back with
 * `window.location.assign(redirect_uri)` — a scripted navigation from the
 * panel's origin, which the browser reports as cross-site. The denial is
 * answered before any plugin code runs (`dsh-host-webserver` answers the bare
 * text `forbidden`). The same layer defaults every route to
 * `auth: 'required'` with a `SameSite=Strict` session cookie, so a same-site
 * landing still answers 401, and `WebRoute` carries only `kind`/`path`/
 * `handler` — a plugin cannot declare itself anonymous, let alone cross-site.
 *
 * A listener the plugin owns on 127.0.0.1 is therefore the only landing that
 * always reaches the handler, and RFC 8252 §7.3 semantics (sub2api
 * `validRedirectURI`) let the port vary per attempt while the path stays
 * pinned, so the provider accepts the reworked `redirect_uri` unchanged.
 *
 * @module sub2api-sync/callback-listener
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { OAUTH_ATTEMPT_TTL_MS } from './oauth.ts'

/** Loopback address the listener binds; never widened to 0.0.0.0. */
const BIND_HOST = '127.0.0.1'

export interface CallbackListenerInput {
  /** Absolute pathname served — the same path the Host route registers. */
  path: string
  /** Renders one landing page for a callback query. */
  handle: (query: URLSearchParams, acceptLanguage: string | undefined) => Promise<string>
  /** Idle shutdown after this long without a request; defaults to the attempt TTL plus a minute. */
  idleMs?: number
}

export interface CallbackListener {
  /** Start (or reuse) the listener and resolve its origin, e.g. `http://127.0.0.1:41234`. */
  ensure(): Promise<string>
  /** Close the listener and cancel the idle timer. Never throws. */
  dispose(): Promise<void>
}

/**
 * One private listener per plugin activation. The port is OS-assigned: an
 * authorization attempt only has to survive the few minutes between the
 * consent page and the redirect, and the attempt TTL bounds that window.
 */
export function createCallbackListener(input: CallbackListenerInput): CallbackListener {
  const idleMs = input.idleMs ?? OAUTH_ATTEMPT_TTL_MS + 60_000
  let server: Server | undefined
  let port: number | undefined
  let starting: Promise<string> | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const stop = async (): Promise<void> => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
    starting = undefined
    const active = server
    server = undefined
    port = undefined
    if (active === undefined) return
    await new Promise<void>((resolve) => {
      active.close(() => { resolve() })
      active.closeAllConnections()
    })
  }

  /** Every served request (and every ensure) postpones the idle shutdown. */
  const touch = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    const timer = setTimeout(() => { void stop() }, idleMs)
    timer.unref?.()
    idleTimer = timer
  }

  const respond = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    touch()
    const send = (status: number, body: string, contentType: string): void => {
      if (res.writableEnded || res.headersSent) return
      res.writeHead(status, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      })
      res.end(body)
    }
    if (req.method !== 'GET') {
      send(405, 'method not allowed', 'text/plain; charset=utf-8')
      return
    }
    // DNS-rebinding fence: only the authority handed to the browser is served.
    const authority = String(req.headers.host ?? '').toLowerCase()
    if (port === undefined || (authority !== `${BIND_HOST}:${String(port)}` && authority !== `localhost:${String(port)}`)) {
      send(403, 'forbidden', 'text/plain; charset=utf-8')
      return
    }
    const url = new URL(req.url ?? '/', `http://${BIND_HOST}:${String(port)}`)
    if (url.pathname !== input.path) {
      send(404, 'not found', 'text/plain; charset=utf-8')
      return
    }
    try {
      send(200, await input.handle(url.searchParams, req.headers['accept-language']), 'text/html; charset=utf-8')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      send(500, `授权回调处理失败：${message}`, 'text/plain; charset=utf-8')
    }
  }

  const start = (): Promise<string> => {
    if (starting !== undefined) return starting
    const created = createServer((req, res) => { void respond(req, res) })
    starting = new Promise<string>((resolve, reject) => {
      created.once('error', reject)
      created.listen(0, BIND_HOST, () => {
        created.off('error', reject)
        const { port: assigned } = created.address() as AddressInfo
        server = created
        port = assigned
        // The listener must never keep the Host process alive on its own.
        created.unref()
        resolve(`http://${BIND_HOST}:${String(assigned)}`)
      })
    }).catch((error: unknown) => {
      starting = undefined
      created.close()
      throw error
    })
    return starting
  }

  return {
    ensure: async () => {
      const origin = await start()
      touch()
      return origin
    },
    dispose: async () => { await stop() },
  }
}
