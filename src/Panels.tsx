import { useEffect, useRef, useState } from 'react'
import { appendUrl, changePin, generateKey, listKeys, listSessions, pinStatus, revokeKey, signOut, type ApiKey, type DeviceSession } from './data'

const date = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

export function CopyButton({ text, className = '' }: { text: string; className?: string }) {
  const [status, setStatus] = useState('Copy')
  const timer = useRef<ReturnType<typeof setTimeout>>()
  useEffect(() => () => clearTimeout(timer.current), [])
  return <button className={className} onClick={async () => {
    clearTimeout(timer.current)
    try { await navigator.clipboard.writeText(text); setStatus('Copied') }
    catch { setStatus('Copy failed') }
    timer.current = setTimeout(() => setStatus('Copy'), 1500)
  }} aria-label={status === 'Copy' ? 'Copy full text' : status}>{status}</button>
}

export function Panel({ title, close, children }: { title: string; close: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const panel = ref.current
    panel?.querySelector<HTMLElement>('button, input')?.focus()
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
      if (event.key !== 'Tab' || !panel) return
      const elements = Array.from(panel.querySelectorAll<HTMLElement>('button:not(:disabled), input, textarea, [tabindex="0"]'))
      const first = elements[0], last = elements[elements.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }
    document.addEventListener('keydown', keyboard)
    return () => { document.removeEventListener('keydown', keyboard); previous?.focus() }
  }, [close])
  return <section className="overlay" role="dialog" aria-modal="true" aria-label={title} ref={ref}>
    <header className="bar"><h2>{title}</h2><button onClick={close}>Close</button></header>
    <div className="panel-body">{children}</div>
  </section>
}

export function ApiKeys({ close }: { close: () => void }) {
  const [keys, setKeys] = useState<ApiKey[]>([])
  const [label, setLabel] = useState('iOS Shortcut')
  const [rawKey, setRawKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const refresh = async () => {
    try { setKeys(await listKeys()) }
    catch { setError('Unable to load API keys.') }
    setLoading(false)
  }
  useEffect(() => { void refresh() }, [])
  const generate = async () => {
    setBusy(true); setError(''); setRawKey('')
    try { setRawKey(await generateKey(label)); await refresh() }
    catch { setError('Unable to generate a key.') }
    setBusy(false)
  }
  return <Panel title="API keys" close={close}>
    <p className="muted">Append text from your share sheet or any HTTP client.</p>
    <h3>Append endpoint</h3>
    <div className="copy-row"><code>{appendUrl}</code><CopyButton text={appendUrl} /></div>
    <form className="key-form" onSubmit={event => { event.preventDefault(); void generate() }}>
      <label htmlFor="key-label">Key label</label>
      <input id="key-label" value={label} onChange={event => setLabel(event.target.value)} maxLength={100} />
      <button disabled={busy}>{busy ? 'Generating…' : 'Generate new key'}</button>
    </form>
    {rawKey && <div className="key-reveal"><p>Copy this key now. It won’t be shown again.</p><div className="copy-row"><code>{rawKey}</code><CopyButton text={rawKey} /></div></div>}
    {error && <p role="alert" className="error">{error}</p>}
    <h3>Existing keys</h3>
    {loading && <p className="muted">Loading…</p>}
    {!loading && !keys.length && <p className="muted">No keys yet.</p>}
    {keys.map(key => <div className="key-item" key={key.id}>
      <div><strong>{key.label}</strong><p className="muted">Created {date(key.created_at)}<br />Last used {key.last_used_at ? date(key.last_used_at) : 'never'}</p></div>
      {key.revoked_at ? <span className="muted">Revoked</span> : <button disabled={busy} onClick={async () => {
        setBusy(true); setError('')
        try { await revokeKey(key.id); await refresh() }
        catch { setError('Unable to revoke key.') }
        setBusy(false)
      }}>Revoke</button>}
    </div>)}
  </Panel>
}

function describeDevice(agent: string | null) {
  if (!agent) return 'Unknown device'
  const device = /iPhone/.test(agent) ? 'iPhone' : /iPad/.test(agent) ? 'iPad' : /Android/.test(agent) ? 'Android'
    : /Macintosh|Mac OS X/.test(agent) ? 'Mac' : /Windows/.test(agent) ? 'Windows' : /Linux/.test(agent) ? 'Linux' : 'Device'
  const browser = /Edg\//.test(agent) ? 'Edge' : /Firefox|FxiOS/.test(agent) ? 'Firefox' : /Chrome|CriOS/.test(agent) ? 'Chrome'
    : /Safari/.test(agent) ? 'Safari' : /Mozilla/.test(agent) ? 'Browser' : agent.slice(0, 40)
  return `${device} · ${browser}`
}

export function Devices({ close }: { close: () => void }) {
  const [sessions, setSessions] = useState<DeviceSession[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const refresh = async () => {
    try { setSessions(await listSessions()); setError('') }
    catch { setError('Unable to load devices.') }
    setLoading(false)
  }
  useEffect(() => { void refresh() }, [])
  const others = sessions.filter(session => !session.is_current).length
  const run = async (scope: 'others' | 'global') => {
    if (scope === 'global' && !window.confirm('Sign out every device, including this one?')) return
    setBusy(true); setError(''); setNotice('')
    try {
      await signOut(scope)
      if (scope === 'others') { setNotice('Signed out all other devices.'); await refresh() }
    } catch { setError('Unable to sign out. Try again.') }
    setBusy(false)
  }
  return <Panel title="Devices" close={close}>
    <p className="muted">Every place pad is signed in. Signing a device out takes effect immediately: it can no longer read or change anything, and it returns to the PIN screen the next time it is used.</p>
    <div className="device-actions">
      <button disabled={busy || loading || !others} onClick={() => void run('others')}>Sign out all other devices{others ? ` (${others})` : ''}</button>
      <button disabled={busy} onClick={() => void run('global')}>Sign out everywhere</button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    <h3>Signed in</h3>
    {loading && <p className="muted">Loading…</p>}
    {sessions.map(session => <div className="key-item" key={session.id}>
      <div><strong>{describeDevice(session.user_agent)}{session.is_current && <span className="muted"> · this device</span>}</strong>
        <p className="muted">Signed in {date(session.created_at)}<br />Last active {session.last_active_at ? date(session.last_active_at) : 'unknown'}{session.ip ? ` · ${session.ip}` : ''}</p></div>
    </div>)}
  </Panel>
}

const pinInput = (id: string, label: string, value: string, set: (value: string) => void) => <>
  <label htmlFor={id}>{label}</label>
  <input id={id} type="password" inputMode="numeric" pattern="[0-9]{4}" maxLength={4} autoComplete="off" value={value}
    onChange={event => set(event.target.value.replace(/\D/g, '').slice(0, 4))} required />
</>

export function PinSettings({ close }: { close: () => void }) {
  const [hasPin, setHasPin] = useState<boolean | null>(null)
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)
  useEffect(() => { void pinStatus().then(status => setHasPin(status.set)).catch(() => setError('Unable to load PIN status.')) }, [])
  const submit = async () => {
    setError(''); setDone(false)
    if (!/^\d{4}$/.test(next)) { setError('A PIN is exactly 4 digits.'); return }
    if (next !== confirm) { setError('The new PINs don’t match.'); return }
    setBusy(true)
    try {
      const result = await changePin(current, next)
      if (result.ok) { setDone(true); setHasPin(true); setCurrent(''); setNext(''); setConfirm('') }
      else if (result.retry_after) setError(`Too many wrong PINs. Try again in ${Math.ceil(result.retry_after / 60)} min.`)
      else setError('Current PIN is wrong.')
    } catch { setError('Unable to change the PIN.') }
    setBusy(false)
  }
  return <Panel title="PIN" close={close}>
    <p className="muted">pad signs in with a 4-digit PIN. After four wrong tries, each further attempt is locked out for longer (up to an hour), on every device.</p>
    {hasPin === null && !error && <p className="muted">Loading…</p>}
    {hasPin !== null && <form className="key-form" onSubmit={event => { event.preventDefault(); void submit() }}>
      {hasPin && pinInput('pin-current', 'Current PIN', current, setCurrent)}
      {pinInput('pin-new', hasPin ? 'New PIN' : 'PIN', next, setNext)}
      {pinInput('pin-confirm', 'Confirm PIN', confirm, setConfirm)}
      <button disabled={busy}>{busy ? 'Saving…' : hasPin ? 'Change PIN' : 'Set PIN'}</button>
    </form>}
    {done && <p role="status">PIN saved. Other signed-in devices stay signed in; use Devices to sign them out.</p>}
    {error && <p role="alert" className="error">{error}</p>}
  </Panel>
}
