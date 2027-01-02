import { type Card, defaultProxyFormat, formatProxy, type ProxyParts, proxyFromCard } from '@aicialnote/core'
import { Activity, ChevronDown, CircleCheck, CircleX, LoaderCircle, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  PROXY_PROTOCOLS,
  type ProxyProtocol,
  type ProxyTestError,
  type ProxyTestResult,
  testProxy,
} from '../data/proxyTest'
import { type MessageKey, useI18n, useT } from '../i18n'
import { copyText } from '../lib/utils'
import { IconButton } from './ui/button'
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from './ui/menu'

const NAME: Record<ProxyProtocol, string> = { socks5: 'SOCKS5', http: 'HTTP', https: 'HTTPS' }

const ERROR: Record<ProxyTestError, MessageKey> = {
  address: 'proxy.err.address',
  auth: 'proxy.err.auth',
  dns: 'proxy.err.dns',
  no_reply: 'proxy.err.noReply',
  protocol: 'proxy.err.protocol',
  rejected: 'proxy.err.rejected',
  timeout: 'proxy.err.timeout',
  tls: 'proxy.err.tls',
  unreachable: 'proxy.err.unreachable',
  signed_out: 'proxy.err.signedOut',
  rate_limited: 'proxy.err.rateLimited',
  server: 'proxy.err.server',
}

interface Row {
  protocol: ProxyProtocol
  /** Missing while the test runs. */
  result?: ProxyTestResult
}

export interface ProxyTestState {
  rows: Row[]
  running: boolean
  /** The protocol written in the card, if any. */
  own?: ProxyProtocol
  run: (protocols: readonly ProxyProtocol[]) => void
  close: () => void
}

/** Test state of a card, or null when the card holds no proxy. Results are never saved. */
export function useProxyTest(card: Card): ProxyTestState | null {
  // A server card has a host too, but it is a machine to log in to.
  const parts: ProxyParts | null = card.template === 'server' ? null : proxyFromCard(card)
  const key = parts ? `${parts.scheme ?? ''} ${formatProxy(parts, 'http')}` : ''
  const [state, setState] = useState<{ key: string; rows: Row[] }>({ key: '', rows: [] })
  const running = useRef<AbortController | null>(null)

  // Leaving the page or editing the proxy makes a running test pointless.
  useEffect(() => () => running.current?.abort(), [key])

  if (!parts) return null
  // Results of the address as it was before an edit say nothing about the new one.
  const rows = state.key === key ? state.rows : []

  const close = () => {
    running.current?.abort()
    setState({ key, rows: [] })
  }
  const run = (protocols: readonly ProxyProtocol[]) => {
    running.current?.abort()
    const abort = new AbortController()
    running.current = abort
    setState({ key, rows: protocols.map((protocol) => ({ protocol })) })
    for (const protocol of protocols) {
      void testProxy(parts, protocol, abort.signal).then((result) => {
        if (abort.signal.aborted) return
        setState((s) => ({ ...s, rows: s.rows.map((r) => (r.protocol === protocol ? { protocol, result } : r)) }))
      })
    }
  }
  const own = defaultProxyFormat(parts)
  return {
    rows,
    running: rows.some((r) => !r.result),
    own: PROXY_PROTOCOLS.find((p) => p === own),
    run,
    close,
  }
}

/**
 * "Test" split button. The main part tests the protocol written in the card, or
 * every protocol when there is none; the arrow picks one.
 */
export function ProxyTestButton({ test }: { test: ProxyTestState }) {
  const t = useT()
  return (
    <div className="flex items-center rounded-md hover:bg-hover has-[[data-state=open]]:bg-hover">
      <button
        type="button"
        data-proxy-test
        title={t('proxy.test.hint')}
        disabled={test.running}
        onClick={() => test.run(test.own ? [test.own] : PROXY_PROTOCOLS)}
        className="inline-flex h-7 items-center gap-1.5 rounded-l-md pr-1 pl-2 text-xs whitespace-nowrap text-fg-2 hover:text-fg disabled:text-fg-3"
      >
        {test.running ? (
          <LoaderCircle className="size-3.5 animate-spin text-fg-3" />
        ) : (
          <Activity className="size-3.5 text-fg-3" />
        )}
        {t('proxy.test')}
      </button>
      <Menu modal={false}>
        <MenuTrigger asChild>
          <button
            type="button"
            aria-label={t('proxy.test.formats')}
            className="inline-flex h-7 w-5 items-center justify-center rounded-r-md text-fg-3 hover:text-fg"
          >
            <ChevronDown className="size-3.5" />
          </button>
        </MenuTrigger>
        <MenuContent align="end" className="w-[260px]">
          <MenuLabel>{t('proxy.test.formats')}</MenuLabel>
          <MenuItem onSelect={() => test.run(PROXY_PROTOCOLS)}>{t('proxy.test.all')}</MenuItem>
          {PROXY_PROTOCOLS.map((p) => (
            <MenuItem key={p} onSelect={() => test.run([p])}>
              <span className={p === test.own ? 'font-medium text-accent' : undefined}>{NAME[p]}</span>
            </MenuItem>
          ))}
          <MenuSeparator />
          <p className="px-2 py-1.5 text-xs text-fg-3">{t('proxy.test.hint')}</p>
        </MenuContent>
      </Menu>
    </div>
  )
}

/** One line per tested protocol, shown between the card's header and its fields. */
export function ProxyTestResults({ test }: { test: ProxyTestState }) {
  const t = useT()
  if (!test.rows.length) return null
  return (
    <div data-proxy-results aria-live="polite" className="flex items-start border-b border-line bg-subtle pr-2 pl-3">
      <ul className="min-w-0 flex-1 py-1.5">
        {test.rows.map((row) => (
          <li
            key={row.protocol}
            data-proxy-result={row.protocol}
            className="flex min-h-7 items-start gap-2 py-1 text-sm"
          >
            <StatusIcon result={row.result} />
            <span className="w-14 shrink-0 text-fg-2">{NAME[row.protocol]}</span>
            <Outcome result={row.result} />
          </li>
        ))}
      </ul>
      <IconButton label={t('proxy.test.close')} size="xs" className="mt-2" onClick={test.close}>
        <X />
      </IconButton>
    </div>
  )
}

function StatusIcon({ result }: { result?: ProxyTestResult }) {
  const size = 'mt-[3px] size-3.5 shrink-0'
  if (!result) return <LoaderCircle className={`${size} animate-spin text-fg-3`} />
  return result.ok ? <CircleCheck className={`${size} text-st-green`} /> : <CircleX className={`${size} text-st-red`} />
}

function Outcome({ result }: { result?: ProxyTestResult }) {
  const { t, intlLocale } = useI18n()
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1400)
    return () => clearTimeout(timer)
  }, [copied])

  if (!result) return <span className="text-fg-3">{t('proxy.test.running')}</span>
  if (!result.ok) return <span className="min-w-0 text-fg-2">{t(ERROR[result.error])}</span>

  const { ip, latencyMs } = result
  const place = [...new Set([countryName(result.country, intlLocale), result.region, result.city])].filter(Boolean)
  const latency = new Intl.NumberFormat(intlLocale, { style: 'unit', unit: 'millisecond' }).format(latencyMs)
  return (
    <>
      <span className="flex min-w-0 flex-1 flex-wrap gap-x-3">
        {ip ? (
          <button
            type="button"
            title={t('field.clickToCopy')}
            onClick={() => void copyText(ip).then(setCopied)}
            className="cursor-copy rounded text-left font-mono break-all text-fg hover:bg-hover"
          >
            {ip}
          </button>
        ) : (
          <span className="text-fg">{t('proxy.test.noIp')}</span>
        )}
        {copied && <span className="text-xs leading-5 font-medium text-accent">{t('field.copied')}</span>}
        {place.length > 0 && <span className="text-fg-2">{place.join(' · ')}</span>}
        {result.org && <span className="text-fg-3">{result.org}</span>}
      </span>
      <span className="shrink-0 pr-1 text-fg-2 tnum" title={t('proxy.test.latency')}>
        {latency}
      </span>
    </>
  )
}

function countryName(code: string | undefined, locale: string) {
  if (!code) return undefined
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(code)
  } catch {
    return code // not an ISO code, e.g. Cloudflare's "T1" for Tor
  }
}
