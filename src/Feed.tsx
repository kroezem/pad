import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { deleteNote, feedNotes, noteAttachments, setPinned, watchNotes, type Block, type Note } from './data'
import { CopyButton } from './Panels'
import { Attachments } from './Attachments'

const ordered = (items: Block[]) => {
  const unique = new Map<string, Block>()
  for (const item of items) {
    const previous = unique.get(item.id)
    if (!previous || item.sent_at >= previous.sent_at) unique.set(item.id, item)
  }
  return [...unique.values()].sort((a, b) => a.sent_at.localeCompare(b.sent_at) || a.id.localeCompare(b.id))
}
const dayKey = (value: string) => new Date(value).toLocaleDateString()
function dayLabel(value: string) {
  const day = new Date(value)
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  if (dayKey(value) === dayKey(today.toISOString())) return 'Today'
  if (dayKey(value) === dayKey(yesterday.toISOString())) return 'Yesterday'
  return day.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', ...(day.getFullYear() !== today.getFullYear() ? { year: 'numeric' as const } : {}) })
}
function timeLeft(expiresAt: string, now: number) {
  const minutes = Math.max(0, Math.floor((Date.parse(expiresAt) - now) / 60000))
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h left`
  return minutes ? `${minutes}m left` : '<1m left'
}
const PinIcon = ({ filled }: { filled: boolean }) => <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round">
  <path d="M9 3h6l-1 6 4 4v2H6v-2l4-4-1-6Z" /><path d="M12 15v6" />
</svg>

function TextBlock({ block, edit, remove, pin, disabled, editing, now }: {
  block: Block; edit: (block: Block) => void; remove: (id: string) => void; pin: (block: Block) => void; disabled: boolean; editing: boolean; now: number
}) {
  const [expanded, setExpanded] = useState(false)
  const [actions, setActions] = useState(false)
  const [long, setLong] = useState(false)
  const text = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLElement>(null)
  const lines = block.content.split('\n')
  const code = block.content.includes('\t') || lines.filter(line => /^ {2,}\S/.test(line)).length >= 2 || (block.content.match(/[{};]/g)?.length || 0) >= 6
  const url = /^https?:\/\/\S+$/i.test(block.content.trim()) ? block.content.trim() : null
  const hasText = !!block.content.trim()
  const expiring = !block.pinned && !!block.expires_at
  const urgent = expiring && Date.parse(block.expires_at!) - now < 3600e3
  useLayoutEffect(() => {
    const element = text.current
    if (!element) return
    const measure = () => setLong(element.scrollHeight > parseFloat(getComputedStyle(element).lineHeight) * 12 + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [block.content, code])
  return <article ref={card} className={`block${actions ? ' actions-open' : ''}${editing ? ' editing' : ''}${block.pinned ? ' pinned' : ''}`} data-note-id={block.id}
    onClick={event => {
      if ((event.target as HTMLElement).closest('a, button') || !window.matchMedia('(hover: none)').matches) return
      setActions(!actions)
    }}>
    <div className="block-head">
      <div className="block-meta">
        <time dateTime={block.sent_at}>{new Date(block.sent_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</time>
        {expiring && <span className={`expiry${urgent ? ' urgent' : ''}`} title={`Deleted at ${new Date(block.expires_at!).toLocaleString()}`}>{timeLeft(block.expires_at!, now)}</span>}
      </div>
      <div className="block-actions">
        <span className="secondary-actions"><button disabled={disabled} onClick={() => edit(block)}>Edit</button><button disabled={disabled} onClick={() => remove(block.id)}>Delete</button></span>
        <button className={`pin${block.pinned ? ' on' : ''}`} disabled={disabled} aria-pressed={!!block.pinned} aria-label={block.pinned ? 'Unpin (expires in 24 hours)' : 'Pin (keep forever)'} title={block.pinned ? 'Pinned · tap to let it expire in 24h' : 'Pin to keep'} onClick={() => pin(block)}><PinIcon filled={!!block.pinned} /></button>
        {hasText && <CopyButton text={block.content} className="block-copy" />}
      </div>
    </div>
    {!!block.attachments?.length && <Attachments items={block.attachments} />}
    <div ref={text} hidden={!hasText} className={`block-body${long && !expanded ? ' is-collapsed' : ''}`}>
      {url ? <a href={url} target="_blank" rel="noopener noreferrer">{url}</a> : <pre className={code ? 'code' : ''}>{block.content}</pre>}
    </div>
    {long && <button className="show-more" onClick={() => {
      const element = card.current
      const feed = element?.closest('.feed')
      const visibleTop = feed ? feed.getBoundingClientRect().top + parseFloat(getComputedStyle(feed).paddingTop) : 0
      if (expanded && element && feed && element.getBoundingClientRect().top < visibleTop) feed.scrollTop += element.getBoundingClientRect().top - visibleTop
      setExpanded(!expanded)
    }}>{expanded ? 'Show less' : 'Show more'}</button>}
    <div className="touch-actions"><button disabled={disabled} onClick={() => edit(block)}>Edit</button><button disabled={disabled} onClick={() => remove(block.id)}>Delete</button></div>
  </article>
}

type Position = { mode: 'reset' | 'prepend' | 'update'; height: number; top: number; bottom: boolean; anchor?: string; offset?: number }
// Messages with files arrive without their attachment rows; fetch them once per note.
const withAttachments = (note: Note | Block, previous?: Block) =>
  ({ ...note, attachments: previous?.attachments ?? ((note as Note).kind === 'files' ? undefined : []) })

export function Feed({ userId, sent, editingId, edit, disabled }: {
  userId: string; sent: Block | null; editingId?: string; edit: (block: Block) => void; disabled: boolean
}) {
  const [items, setItems] = useState<Block[]>([])
  const [loading, setLoading] = useState(true)
  const [more, setMore] = useState(false)
  const [error, setError] = useState('')
  const [newBlocks, setNewBlocks] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  const itemsRef = useRef(items)
  itemsRef.current = items
  const moreRef = useRef(false)
  const loadingRef = useRef(false)
  const generation = useRef(0)
  const position = useRef<Position | null>(null)
  const initialized = useRef(false)
  const refreshRef = useRef<() => void>(() => {})
  const eventVersion = useRef(0)
  const fetching = useRef(new Set<string>())
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000)
    const wake = () => setNow(Date.now())
    document.addEventListener('visibilitychange', wake)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', wake) }
  }, [])
  // Expired messages disappear right away; the server deletes them within ten minutes.
  const visible = items.filter(item => item.pinned || !item.expires_at || Date.parse(item.expires_at) > now)
  const capture = useCallback((mode: Position['mode'], arrival = false) => {
    const element = scroller.current
    if (!element) return
    const bottom = element.scrollHeight - element.scrollTop - element.clientHeight < 100
    const top = element.getBoundingClientRect().top
    const anchor = Array.from(element.querySelectorAll<HTMLElement>('[data-note-id]')).find(block => block.getBoundingClientRect().bottom >= top)
    position.current = { mode, height: element.scrollHeight, top: element.scrollTop, bottom, anchor: anchor?.dataset.noteId, offset: anchor ? anchor.getBoundingClientRect().top - top : undefined }
    if (arrival && !bottom) setNewBlocks(true)
  }, [])
  useLayoutEffect(() => {
    const element = scroller.current
    const saved = position.current
    if (!element || !saved) return
    position.current = null
    if (saved.mode === 'reset' || (saved.mode === 'update' && saved.bottom)) {
      element.scrollTop = element.scrollHeight
      setNewBlocks(false)
    } else if (saved.mode === 'prepend') element.scrollTop = saved.top + element.scrollHeight - saved.height
    else {
      const anchor = Array.from(element.querySelectorAll<HTMLElement>('[data-note-id]')).find(block => block.dataset.noteId === saved.anchor)
      if (anchor && saved.offset !== undefined) element.scrollTop += anchor.getBoundingClientRect().top - element.getBoundingClientRect().top - saved.offset
      else element.scrollTop = saved.top
    }
  }, [items])
  // Fill in attachments for notes that arrived through Realtime or a send.
  useEffect(() => {
    for (const item of items) {
      if (item.attachments || fetching.current.has(item.id)) continue
      fetching.current.add(item.id)
      void noteAttachments(item.id).then(attachments => {
        capture('update')
        setItems(previous => previous.map(entry => entry.id === item.id ? { ...entry, attachments } : entry))
      }).catch(() => {}).finally(() => fetching.current.delete(item.id))
    }
  }, [items, capture])

  useEffect(() => {
    const request = ++generation.current
    let active = true
    initialized.current = false
    setLoading(true); setError(''); setNewBlocks(false)
    loadingRef.current = true
    moreRef.current = false
    const fetchWindow = async (reset = false) => {
      const eventsAtStart = eventVersion.current
      const count = reset ? 50 : Math.max(50, itemsRef.current.length)
      try {
        let found: Block[] = []
        let before: string | null = null
        let hasMore = false
        do {
          const page: Block[] = await feedNotes(before)
          found = [...found, ...page]
          hasMore = page.length >= 50
          before = page[page.length - 1]?.sent_at || null
        } while (found.length < count && hasMore)
        if (!active || request !== generation.current) return
        if (eventVersion.current !== eventsAtStart) return
        const previousIds = new Set(itemsRef.current.map(item => item.id))
        capture(reset ? 'reset' : 'update', !reset && found.some(item => !previousIds.has(item.id)))
        setItems(ordered(found)); setMore(hasMore); moreRef.current = hasMore
        setError(''); initialized.current = true
      } catch { if (active) setError('Unable to load messages. Your draft is still available.') }
      finally {
        if (active) { setLoading(false); loadingRef.current = false }
        if (active && eventVersion.current !== eventsAtStart) refreshRef.current()
      }
    }
    let refreshTimer: ReturnType<typeof setTimeout>
    refreshRef.current = () => {
      clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => { void fetchWindow(!initialized.current) }, 250)
    }
    void fetchWindow(true)
    const unsubscribe = watchNotes(userId, event => {
      if (!active) return
      if (event.type === 'READY') { refreshRef.current(); return }
      ++eventVersion.current
      if (event.type === 'DELETE') {
        capture('update')
        setItems(previous => previous.filter(item => item.id !== event.id))
      } else {
        capture('update', !itemsRef.current.some(item => item.id === event.note.id))
        setItems(previous => ordered([...previous.filter(item => item.id !== event.note.id), withAttachments(event.note, previous.find(item => item.id === event.note.id))]))
      }
    })
    const refresh = () => refreshRef.current()
    const visibility = () => { if (document.visibilityState === 'visible') refresh() }
    window.addEventListener('focus', refresh)
    window.addEventListener('online', refresh)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      active = false; clearTimeout(refreshTimer); unsubscribe()
      window.removeEventListener('focus', refresh)
      window.removeEventListener('online', refresh)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [userId, capture])
  useEffect(() => {
    if (!sent) return
    ++eventVersion.current
    capture('update', true)
    setItems(previous => ordered([...previous.filter(item => item.id !== sent.id), withAttachments(sent, previous.find(item => item.id === sent.id))]))
  }, [sent, capture])

  const loadOlder = async () => {
    if (loadingRef.current || !moreRef.current) return
    loadingRef.current = true; setLoading(true); setError('')
    const request = generation.current
    const eventsAtStart = eventVersion.current
    try {
      const page = await feedNotes(itemsRef.current[0]?.sent_at)
      if (request !== generation.current) return
      if (eventVersion.current !== eventsAtStart) { refreshRef.current(); return }
      capture('prepend')
      setItems(previous => ordered([...page, ...previous]))
      setMore(page.length >= 50); moreRef.current = page.length >= 50
    } catch { if (request === generation.current) setError('Unable to load older messages.') }
    finally { if (request === generation.current) { setLoading(false); loadingRef.current = false } }
  }
  const pin = async (block: Block) => {
    setError('')
    try {
      const note = await setPinned(block.id, !block.pinned)
      setItems(previous => previous.map(item => item.id === note.id ? { ...item, pinned: note.pinned, expires_at: note.expires_at } : item))
    } catch { setError('Unable to update pin.') }
  }
  const remove = async (id: string) => {
    if (!window.confirm('Delete this message? This cannot be undone.')) return
    setDeleting(true); setError('')
    try {
      await deleteNote(id)
      ++eventVersion.current
      capture('update'); setItems(previous => previous.filter(item => item.id !== id))
    } catch { setError('Unable to delete message.') }
    setDeleting(false)
  }
  return <div className="feed-wrap">
    <div className="feed" ref={scroller} aria-label="Messages" onScroll={() => {
      const element = scroller.current
      if (!element) return
      if (element.scrollHeight - element.scrollTop - element.clientHeight < 100) setNewBlocks(false)
      if (element.scrollTop < 160) void loadOlder()
    }}>
      <div className="feed-column">
        {more && <button className="load-more" disabled={loading} onClick={() => void loadOlder()}>Load older</button>}
        {loading && <p className="feed-message muted" role="status">Loading…</p>}
        {error && <p className="feed-message error" role="alert">{error} <button onClick={() => refreshRef.current()}>Retry</button></p>}
        {!loading && !visible.length && !error && <p className="feed-message muted">Nothing here. Messages and files last 24 hours unless pinned.</p>}
        {visible.map((block, index) => <div key={block.id}>
          {(!index || dayKey(visible[index - 1].sent_at) !== dayKey(block.sent_at)) && <div className="day-divider">{dayLabel(block.sent_at)}</div>}
          <TextBlock block={block} edit={edit} remove={id => void remove(id)} pin={block => void pin(block)} disabled={disabled || deleting} editing={editingId === block.id} now={now} />
        </div>)}
      </div>
    </div>
    {newBlocks && <button className="new-pill" onClick={() => { if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight; setNewBlocks(false) }}>Latest ↓</button>}
  </div>
}
