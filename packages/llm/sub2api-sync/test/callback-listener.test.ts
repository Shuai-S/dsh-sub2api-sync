/**
 * Unit coverage for the plugin-owned loopback callback listener: the landing
 * the Host's admission layer cannot serve (cross-site navigation → bare
 * `forbidden`, same-site without a session cookie → `unauthorized`).
 *
 * @module sub2api-sync/test/callback-listener
 */

import http from 'node:http'
import { describe, expect, it } from 'vitest'
import { createCallbackListener } from '../src/callback-listener.ts'

const CALLBACK_PATH = '/plugins/dsh-sub2api-sync/oauth/callback'

interface Answer {
  status: number
  body: string
  headers: http.IncomingHttpHeaders
}

/** Raw request: the Host header must stay controllable for the fence test. */
function request(origin: string, path: string, options: { method?: string; host?: string } = {}): Promise<Answer> {
  const url = new URL(origin)
  return new Promise<Answer>((resolve, reject) => {
    const req = http.request({
      host: url.hostname,
      port: url.port,
      path,
      method: options.method ?? 'GET',
      headers: { host: options.host ?? url.host },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

describe('callback listener', () => {
  it('serves the registered path and hands the query to the handler', async () => {
    const listener = createCallbackListener({
      path: CALLBACK_PATH,
      handle: async (query) => `<p>${query.get('code') ?? ''}</p>`,
      idleMs: 60_000,
    })
    const origin = await listener.ensure()
    try {
      expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      const answer = await request(origin, `${CALLBACK_PATH}?code=abc&state=xyz`)
      expect(answer.status).toBe(200)
      expect(answer.body).toBe('<p>abc</p>')
      expect(answer.headers['content-type']).toBe('text/html; charset=utf-8')
      expect(answer.headers['cache-control']).toBe('no-store')
      expect(answer.headers['referrer-policy']).toBe('no-referrer')
    } finally {
      await listener.dispose()
    }
  })

  it('reuses one listener across calls', async () => {
    const listener = createCallbackListener({ path: CALLBACK_PATH, handle: async () => 'ok', idleMs: 60_000 })
    try {
      const first = await listener.ensure()
      const second = await listener.ensure()
      expect(second).toBe(first)
    } finally {
      await listener.dispose()
    }
  })

  it('answers 404 for any other path', async () => {
    const listener = createCallbackListener({ path: CALLBACK_PATH, handle: async () => 'ok', idleMs: 60_000 })
    const origin = await listener.ensure()
    try {
      const answer = await request(origin, '/plugins/dsh-sub2api-sync/oauth/status')
      expect(answer.status).toBe(404)
      expect(answer.body).toBe('not found')
    } finally {
      await listener.dispose()
    }
  })

  it('answers 405 for a non-GET callback', async () => {
    const listener = createCallbackListener({ path: CALLBACK_PATH, handle: async () => 'ok', idleMs: 60_000 })
    const origin = await listener.ensure()
    try {
      const answer = await request(origin, `${CALLBACK_PATH}?code=abc`, { method: 'POST' })
      expect(answer.status).toBe(405)
    } finally {
      await listener.dispose()
    }
  })

  it('refuses a foreign Host (DNS rebinding fence)', async () => {
    const listener = createCallbackListener({ path: CALLBACK_PATH, handle: async () => 'ok', idleMs: 60_000 })
    const origin = await listener.ensure()
    try {
      const answer = await request(origin, `${CALLBACK_PATH}?code=abc`, { host: 'evil.example' })
      expect(answer.status).toBe(403)
      expect(answer.body).toBe('forbidden')
    } finally {
      await listener.dispose()
    }
  })

  it('answers 500 instead of hanging when the handler throws', async () => {
    const listener = createCallbackListener({
      path: CALLBACK_PATH,
      handle: async () => { throw new Error('Exchange failed') },
      idleMs: 60_000,
    })
    const origin = await listener.ensure()
    try {
      const answer = await request(origin, `${CALLBACK_PATH}?code=abc`)
      expect(answer.status).toBe(500)
      expect(answer.body.startsWith('授权回调处理失败：Exchange failed')).toBe(true)
    } finally {
      await listener.dispose()
    }
  })

  it('stops listening on dispose', async () => {
    const listener = createCallbackListener({ path: CALLBACK_PATH, handle: async () => 'ok', idleMs: 60_000 })
    const origin = await listener.ensure()
    await listener.dispose()
    await expect(request(origin, `${CALLBACK_PATH}?code=abc`)).rejects.toThrow()
  })

  it('shuts down after the idle window', async () => {
    const listener = createCallbackListener({ path: CALLBACK_PATH, handle: async () => 'ok', idleMs: 50 })
    const origin = await listener.ensure()
    await new Promise((resolve) => setTimeout(resolve, 300))
    await expect(request(origin, `${CALLBACK_PATH}?code=abc`)).rejects.toThrow()
    // A later authorization attempt simply starts a fresh listener.
    const revived = await listener.ensure()
    expect((await request(revived, CALLBACK_PATH)).status).toBe(200)
    await listener.dispose()
  })
})
