import type { ProxyParts } from '@aicialnote/core'
import { HEADERS } from './auth'

export const PROXY_PROTOCOLS = ['socks5', 'http', 'https'] as const
export type ProxyProtocol = (typeof PROXY_PROTOCOLS)[number]

/** The first group comes from server/internal/proxytest, the second from the request to our own server. */
export const PROXY_TEST_ERRORS = [
  'address',
  'auth',
  'dns',
  'no_reply',
  'protocol',
  'rejected',
  'timeout',
  'tls',
  'unreachable',

  'signed_out',
  'rate_limited',
  'server',
] as const
export type ProxyTestError = (typeof PROXY_TEST_ERRORS)[number]

export type ProxyTestResult =
  | { ok: true; latencyMs: number; ip?: string; country?: string; region?: string; city?: string; org?: string }
  | { ok: false; error: ProxyTestError }

const failed = (error: ProxyTestError): ProxyTestResult => ({ ok: false, error })

/**
 * Asks our server to try the proxy; a browser can't pick a proxy for a request.
 * This is the only call that sends something from a card to the server.
 */
export async function testProxy(
  parts: ProxyParts,
  protocol: ProxyProtocol,
  signal: AbortSignal,
): Promise<ProxyTestResult> {
  const { host, port, username, password } = parts
  try {
    const res = await fetch('/auth/proxy-test', {
      method: 'POST',
      headers: { ...HEADERS, 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ protocol, host, port, username, password }),
      signal,
    })
    if (res.status === 401) return failed('signed_out')
    if (res.status === 429) return failed('rate_limited')
    if (!res.ok) return failed('server')
    const body = (await res.json()) as ProxyTestResult
    if (body.ok || PROXY_TEST_ERRORS.includes(body.error)) return body
    return failed('server')
  } catch {
    return failed('server')
  }
}
