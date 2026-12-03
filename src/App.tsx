import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { checkSession, formatSize, getSession, PinError, signInWithPin, signOut, watchAuth, type Block, type Session } from './data'
import { usePad } from './usePad'
import { ApiKeys, Devices, PinSettings } from './Panels'
import { Feed } from './Feed'
import { Background } from './Background'

// The app shell is sized to the visual viewport, so the on-screen keyboard
// shrinks the shell instead of covering the composer.
function useViewport() {
  useEffect(() => {
    const root = document.documentElement
    const viewport = window.visualViewport
    const coarse = window.matchMedia('(pointer: coarse)')
    let frame = 0
    const update = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const height = viewport?.height ?? window.innerHeight
        const top = viewport?.offsetTop ?? 0
        // iOS does not always shrink innerHeight vs. the visual viewport, so on touch
        // devices a focused text field is the reliable sign that the keyboard is up.
        const active = document.activeElement as HTMLElement | null
        const typing = !!active && (active.tagName === 'TEXTAREA' || (active.tagName === 'INPUT' && !['button', 'checkbox', 'radio', 'file', 'submit'].includes((active as HTMLInputElement).type)) || active.isContentEditable)
        const keyboard = (typing && coarse.matches) || window.innerHeight - height > 120
        root.style.setProperty('--vvh', `${height}px`)
        root.style.setProperty('--vvt', `${top}px`)
        root.classList.toggle('keyboard-open', keyboard)
        // iOS sometimes scrolls the page behind the fixed shell when focusing; undo it.
        if (window.scrollY && !keyboard) window.scrollTo(0, 0)
      })
    }
    update()
    viewport?.addEventListener('resize', update)
    viewport?.addEventListener('scroll', update)
    window.addEventListener('resize', update)
    document.addEventListener('focusin', update)
    document.addEventListener('focusout', update)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('focusin', update)
      document.removeEventListener('focusout', update)
      viewport?.removeEventListener('resize', update)
      viewport?.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [])
}

const PIN_LENGTH = 4
function Login() {
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [lockedUntil, setLockedUntil] = useState(0)
  const [now, setNow] = useState(Date.now())
  const [shake, setShake] = useState(0)
  const locked = lockedUntil > now
  useEffect(() => {
    if (!lockedUntil) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [lockedUntil])
  const submit = useCallback(async (value: string) => {
    setBusy(true); setError('')
    try { await signInWithPin(value) }
    catch (caught) {
      setPin(''); setShake(count => count + 1)
      setError(caught instanceof PinError ? caught.message : 'Unable to sign in. Try again.')
      if (caught instanceof PinError && caught.retryAfter) { setLockedUntil(Date.now() + caught.retryAfter * 1000); setNow(Date.now()) }
      setBusy(false)
    }
  }, [])
  const pinRef = useRef('')
  pinRef.current = pin
  const press = useCallback((key: string) => {
    if (busy || locked) return
    const value = pinRef.current
    if (key === 'back') { pinRef.current = value.slice(0, -1); setPin(pinRef.current); return }
    if (value.length >= PIN_LENGTH) return
    setError('')
    pinRef.current = value + key
    setPin(pinRef.current)
    if (pinRef.current.length === PIN_LENGTH) void submit(pinRef.current)
  }, [busy, locked, submit])
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (/^[0-9]$/.test(event.key)) { event.preventDefault(); press(event.key) }
      else if (event.key === 'Backspace') { event.preventDefault(); press('back') }
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [press])
  const wait = Math.ceil((lockedUntil - now) / 1000)
  return <main className="login">
    <div className="pin-pad">
      <h1>pad</h1>
      <div key={shake} className={`pin-dots${shake ? ' shake' : ''}`} role="status" aria-label={`${pin.length} of ${PIN_LENGTH} digits entered`}>
        {Array.from({ length: PIN_LENGTH }, (_, index) => <span key={index} className={index < pin.length ? 'filled' : ''} />)}
      </div>
      <p className={`pin-message${error ? ' error' : ' muted'}`} role="alert">
        {busy ? 'Signing in…' : locked ? `Locked · try again in ${wait >= 60 ? `${Math.ceil(wait / 60)} min` : `${wait}s`}` : error || 'Enter PIN'}
      </p>
      <div className="keypad">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(key => <button key={key} disabled={busy || locked} onClick={() => press(key)}>{key}</button>)}
        <span />
        <button disabled={busy || locked} onClick={() => press('0')}>0</button>
        <button disabled={busy || locked || !pin} onClick={() => press('back')} aria-label="Delete digit">⌫</button>
      </div>
    </div>
  </main>
}

function Composer({ pad, blocked }: { pad: ReturnType<typeof usePad>; blocked: boolean }) {
  const textarea = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const resize = useCallback(() => {
    const element = textarea.current
    if (!element) return
    element.style.height = '0px'
    const style = getComputedStyle(element)
    element.style.height = `${Math.min(Math.max(element.scrollHeight, parseFloat(style.minHeight)), parseFloat(style.maxHeight))}px`
  }, [])
  useLayoutEffect(() => { resize() }, [pad.text, resize])
  useLayoutEffect(() => {
    window.addEventListener('resize', resize)
    window.visualViewport?.addEventListener('resize', resize)
    return () => { window.removeEventListener('resize', resize); window.visualViewport?.removeEventListener('resize', resize) }
  }, [resize])
  useEffect(() => { if (pad.editing) textarea.current?.focus({ preventScroll: true }) }, [pad.editing])
  const status = pad.progress ? `Uploading ${pad.progress.done + 1 > pad.progress.total ? pad.progress.total : pad.progress.done + 1} of ${pad.progress.total}…`
    : pad.sending ? 'Sending…' : ''
  return <footer className="composer">
    {!!pad.files.length && <div className="pending-files" aria-label="Attachments to send">
      {pad.files.map(item => <div className="pending-file" key={item.id}>
        {item.preview ? <img src={item.preview} alt="" /> : <span className="file-badge">{item.file.name.split('.').pop()?.slice(0, 4).toUpperCase() || 'FILE'}</span>}
        <span className="pending-name">{item.file.name}<br /><span className="muted">{formatSize(item.file.size)}</span></span>
        <button disabled={pad.sending} aria-label={`Remove ${item.file.name}`} onClick={() => pad.removeFile(item.id)}>×</button>
      </div>)}
    </div>}
    <textarea ref={textarea} aria-label={pad.editing ? 'Edit message' : 'Message'} rows={1} placeholder={pad.files.length ? 'Add a note…' : 'Write something…'} value={pad.text}
      disabled={pad.sending || blocked} spellCheck={false} enterKeyHint="enter"
      onChange={event => pad.change(event.target.value)}
      onPaste={event => {
        const files = Array.from(event.clipboardData.files)
        if (files.length && !pad.editing) { event.preventDefault(); void pad.addFiles(files) }
      }}
      onKeyDown={event => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing && !blocked) { event.preventDefault(); void pad.send() }
      }} />
    <div className="composer-meta">
      <div>
        {!pad.editing && <>
          <input ref={picker} type="file" multiple hidden tabIndex={-1} onChange={event => { if (event.target.files) void pad.addFiles(event.target.files); event.target.value = '' }} />
          <button className="attach" disabled={blocked || pad.sending} onClick={() => picker.current?.click()} aria-label="Attach files">+ File</button>
        </>}
        <span role="status" aria-live="polite">
          {status || (pad.failed ? <>Failed · <button disabled={blocked} onClick={() => void pad.send()}>Retry</button></> : pad.editing ? 'Editing message' : pad.notice)}
          {pad.editing && !pad.sending && <> · <button disabled={blocked} onClick={pad.cancel}>Cancel</button></>}
        </span>
      </div>
      <div><span className="send-hint">⌘/Ctrl + Enter</span><button className="send" disabled={blocked || pad.sending || !pad.canSend} onClick={() => void pad.send()}>Send</button></div>
    </div>
  </footer>
}

type PanelName = 'keys' | 'devices' | 'pin' | null
function Scratchpad({ session }: { session: Session }) {
  const pad = usePad(session.user.id)
  const [panel, setPanel] = useState<PanelName>(null)
  const [menu, setMenu] = useState(false)
  const [busy, setBusy] = useState(false)
  const [authError, setAuthError] = useState('')
  const [editTarget, setEditTarget] = useState<Block | null>(null)
  const [dragging, setDragging] = useState(false)
  const dialog = useRef<HTMLDivElement>(null)
  const dragDepth = useRef(0)
  // A device signed out elsewhere drops back to the PIN screen as soon as it is used.
  useEffect(() => {
    const check = () => { if (document.visibilityState === 'visible') void checkSession() }
    check()
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => { window.removeEventListener('focus', check); document.removeEventListener('visibilitychange', check) }
  }, [])
  useEffect(() => {
    if (!editTarget) return
    const previous = document.activeElement as HTMLElement | null
    const element = dialog.current
    element?.querySelector<HTMLButtonElement>('button')?.focus()
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !pad.sending) setEditTarget(null)
      if (event.key !== 'Tab' || !element) return
      const buttons = Array.from(element.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
      if (!buttons.length) { event.preventDefault(); return }
      const first = buttons[0], last = buttons[buttons.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', keydown)
    return () => { document.removeEventListener('keydown', keydown); previous?.focus({ preventScroll: true }) }
  }, [editTarget, pad.sending])
  const closePanel = useCallback(() => setPanel(null), [])
  const edit = (block: Block) => { if (pad.text.trim() || pad.files.length) setEditTarget(block); else pad.edit(block) }
  const logout = async () => {
    setMenu(false); setBusy(true); setAuthError('')
    try { await signOut('local') } catch { setAuthError('Unable to sign out. Try again.') }
    setBusy(false)
  }
  const open = (name: PanelName) => { setMenu(false); setPanel(name) }
  const hasFiles = (event: React.DragEvent) => Array.from(event.dataTransfer.types).includes('Files')
  return <><Background /><main className="app-shell"
    onDragEnter={event => { if (!hasFiles(event) || pad.editing) return; dragDepth.current++; setDragging(true) }}
    onDragOver={event => { if (hasFiles(event) && !pad.editing) event.preventDefault() }}
    onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false) }}
    onDrop={event => {
      if (!hasFiles(event)) return
      event.preventDefault(); dragDepth.current = 0; setDragging(false)
      if (!pad.editing) void pad.addFiles(event.dataTransfer.files)
    }}>
    <div className="menu-wrap"><button className="menu-button" aria-expanded={menu} aria-controls="pad-menu" aria-label="Open menu" onClick={() => setMenu(!menu)}>•••</button>
      {menu && <><button className="menu-dismiss" aria-label="Close menu" onClick={() => setMenu(false)} tabIndex={-1} /><div className="menu" id="pad-menu" onKeyDown={event => { if (event.key === 'Escape') setMenu(false) }}>
        <button onClick={() => open('devices')}>Devices</button>
        <button onClick={() => open('pin')}>PIN</button>
        <button onClick={() => open('keys')}>API key</button>
        <button disabled={busy || pad.sending} onClick={() => void logout()}>Sign out</button>
      </div></>}
    </div>
    {authError && <div className="auth-error error" role="alert">{authError}</div>}
    <Feed userId={session.user.id} sent={pad.sent} editingId={pad.editing?.id} edit={edit} disabled={busy || pad.sending || !!editTarget} />
    <Composer pad={pad} blocked={busy || !!panel || !!editTarget} />
    {dragging && <div className="drop-overlay" aria-hidden="true"><span>Drop files to attach</span></div>}
    {editTarget && <div className="dialog-backdrop"><div ref={dialog} className="draft-dialog" role="dialog" aria-modal="true" aria-label="Draft already in composer"><p>You have an unsent draft in the composer.</p><button disabled={pad.sending} onClick={async () => { if (await pad.send()) { pad.edit(editTarget); setEditTarget(null) } }}>Send draft first</button><button disabled={pad.sending} onClick={() => { pad.edit(editTarget); setEditTarget(null) }}>Discard draft text</button><button disabled={pad.sending} onClick={() => setEditTarget(null)}>Cancel</button>{pad.failed && <p className="error" role="alert">Failed · Try sending again.</p>}</div></div>}
    {panel === 'keys' && <ApiKeys close={closePanel} />}
    {panel === 'devices' && <Devices close={closePanel} />}
    {panel === 'pin' && <PinSettings close={closePanel} />}
  </main></>
}

export default function App() {
  useViewport()
  const [session, setSession] = useState<Session | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  useEffect(() => {
    let active = true
    let authEvent = false
    const unsubscribe = watchAuth(next => {
      if (active) { authEvent = true; setSession(next); setLoading(false); setError(false) }
    })
    void getSession().then(session => {
      if (active && !authEvent) { setSession(session); setLoading(false) }
    }).catch(() => { if (active) { setError(true); setLoading(false) } })
    return () => { active = false; unsubscribe() }
  }, [])
  if (loading) return <main className="login"><p className="muted">Loading…</p></main>
  if (error) return <main className="login"><p className="error">Unable to load your session. <button onClick={() => window.location.reload()}>Retry</button></p></main>
  return session ? <Scratchpad key={session.user.id} session={session} /> : <Login />
}
