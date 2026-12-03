import { createClient, FunctionsHttpError } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL?.trim()
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim()
if (!url || !anonKey) {
  throw new Error('pad requires VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY. Set them in .env.local or the deployment environment.')
}
export const appendUrl = `${url.replace(/\/$/, '')}/functions/v1/append`
const client = createClient(url, anonKey, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
})
const BUCKET = 'pad'
export const MAX_FILE_BYTES = 50 * 1024 * 1024
export const MAX_FILES = 10

export type Session = { user: { id: string } }
export type Attachment = {
  id: string; storage_path: string; filename: string; mime_type: string; size_bytes: number
  width?: number | null; height?: number | null
}
export type Block = { id: string; content: string; created_at: string; sent_at: string; pinned?: boolean; expires_at?: string; attachments?: Attachment[] }
export type Note = Block & { user_id: string; updated_at: string; kind?: string }
export type ApiKey = { id: string; label: string; created_at: string; last_used_at: string | null; revoked_at: string | null }
export type DeviceSession = { id: string; created_at: string; last_active_at: string | null; user_agent: string | null; ip: string | null; is_current: boolean }
export type NoteEvent = { type: 'INSERT' | 'UPDATE'; note: Note } | { type: 'DELETE'; id: string } | { type: 'READY' }
export type Upload = { path: string; filename: string; width?: number; height?: number }

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
export async function getSession(): Promise<Session | null> {
  const { data, error } = await client.auth.getSession()
  if (error) throw error
  return data.session
}
export function watchAuth(callback: (session: Session | null) => void) {
  const { data: { subscription } } = client.auth.onAuthStateChange((_event, session) => callback(session))
  return () => subscription.unsubscribe()
}
export class PinError extends Error {
  constructor(message: string, readonly retryAfter: number | null = null) { super(message) }
}
export async function signInWithPin(pin: string) {
  const { data, error } = await client.functions.invoke<{ token_hash: string }>('pin-login', { body: { pin } })
  if (error) {
    let body: { error?: string; retry_after?: number | null } = {}
    if (error instanceof FunctionsHttpError) {
      try { body = await (error.context as Response).json() } catch { /* Not JSON. */ }
      const status = (error.context as Response).status
      if (status === 409) throw new PinError('No PIN is set yet. Set one from a signed-in device or the SQL editor.')
      if (status === 401 || status === 429) throw new PinError('Wrong PIN.', body.retry_after ?? null)
    }
    throw new PinError('Unable to sign in. Try again.')
  }
  if (!data?.token_hash) throw new PinError('Unable to sign in. Try again.')
  const { error: verifyError } = await client.auth.verifyOtp({ token_hash: data.token_hash, type: 'magiclink' })
  if (verifyError) throw new PinError('Unable to sign in. Try again.')
}
export async function signOut(scope: 'local' | 'others' | 'global' = 'local') {
  const { error } = await client.auth.signOut({ scope })
  if (error) throw error
}
const isRevoked = (error: { message?: string } | null) => !!error?.message?.includes('session revoked')
// Signs this device out if its session was revoked elsewhere. Returns false when revoked.
export async function checkSession() {
  const { data, error } = await client.rpc('pad_session_active')
  if (error && !isRevoked(error)) return true // Network trouble is not a revocation.
  if (data === true) return true
  await client.auth.signOut({ scope: 'local' }).catch(() => {})
  return false
}

async function rpc<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  const { data, error } = await client.rpc(name, args)
  if (error) {
    if (isRevoked(error)) await client.auth.signOut({ scope: 'local' }).catch(() => {})
    throw error
  }
  return data as T
}
export const listSessions = () => rpc<DeviceSession[]>('list_sessions')
export const pinStatus = () => rpc<{ set: boolean }>('pin_status')
export const changePin = (current: string, next: string) =>
  rpc<{ ok: boolean; wrong?: boolean; retry_after?: number }>('change_pin', { p_current: current || null, p_new: next })

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
async function noteRpc(name: string, args?: Record<string, unknown>): Promise<Note> {
  const data = await rpc<Note | Note[]>(name, args)
  const note = Array.isArray(data) ? data[0] : data
  if (!note?.id) throw new Error('No note returned')
  return note
}
export const sendMessage = (content: string, files: Upload[] = []) => noteRpc('send_message', { p_content: content, p_files: files })
export const updateNote = (id: string, content: string) => noteRpc('update_note', { p_id: id, p_content: content })
export async function deleteNote(id: string) {
  const paths = await rpc<string[] | null>('delete_note', { p_id: id })
  if (paths?.length) await client.storage.from(BUCKET).remove(paths) // Best effort: the message is already gone.
}
export const feedNotes = (before: string | null = null, limit = 50) =>
  rpc<Block[]>('feed_notes', { p_before: before, p_limit: limit })
export const setPinned = (id: string, pinned: boolean) => noteRpc('set_pinned', { p_id: id, p_pinned: pinned })
export const noteAttachments = (id: string) => rpc<Attachment[]>('note_attachments', { p_id: id })

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------
const safeName = (name: string) =>
  name.normalize('NFKD').replace(/[^\w.\- ]+/g, '').replace(/\s+/g, '-').replace(/^\.+/, '').slice(-120) || 'file'

export async function imageSize(file: File): Promise<{ width?: number; height?: number }> {
  if (!file.type.startsWith('image/')) return {}
  try {
    const bitmap = await createImageBitmap(file)
    const size = { width: bitmap.width, height: bitmap.height }
    bitmap.close()
    return size
  } catch { return {} }
}
export async function uploadFiles(userId: string, files: { file: File; width?: number; height?: number }[], progress?: (done: number) => void) {
  const uploaded: Upload[] = []
  try {
    for (const { file, width, height } of files) {
      const path = `${userId}/${crypto.randomUUID()}/${safeName(file.name)}`
      const { error } = await client.storage.from(BUCKET).upload(path, file, {
        contentType: file.type || 'application/octet-stream', upsert: false, cacheControl: '31536000',
      })
      if (error) throw error
      uploaded.push({ path, filename: file.name || 'file', width, height })
      progress?.(uploaded.length)
    }
    return uploaded
  } catch (error) {
    await removeUploads(uploaded)
    if (!(await checkSession())) throw new Error('Session revoked')
    throw error
  }
}
export async function removeUploads(uploads: Upload[]) {
  if (uploads.length) await client.storage.from(BUCKET).remove(uploads.map(item => item.path)).catch(() => {})
}

// Signed URLs are batched and cached until shortly before they expire.
const SIGN_SECONDS = 3600
const signed = new Map<string, { url: string; expires: number }>()
let queue: { key: string; path: string; download: boolean; resolve: (url: string | null) => void }[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
async function flush() {
  const batch = queue
  queue = []; flushTimer = null
  for (const download of [false, true]) {
    const items = batch.filter(item => item.download === download)
    if (!items.length) continue
    const paths = [...new Set(items.map(item => item.path))]
    const { data } = await client.storage.from(BUCKET).createSignedUrls(paths, SIGN_SECONDS, download ? { download: true } : undefined)
    const found = new Map((data || []).filter(entry => entry.signedUrl && entry.path).map(entry => [entry.path!, entry.signedUrl!]))
    for (const item of items) {
      const value = found.get(item.path) || null
      if (value) signed.set(item.key, { url: value, expires: Date.now() + (SIGN_SECONDS - 300) * 1000 })
      item.resolve(value)
    }
  }
}
export function signedUrl(path: string, download = false): Promise<string | null> {
  const key = `${download ? 'dl' : 'view'}:${path}`
  const cached = signed.get(key)
  if (cached && cached.expires > Date.now()) return Promise.resolve(cached.url)
  return new Promise(resolve => {
    queue.push({ key, path, download, resolve })
    flushTimer ??= setTimeout(() => { void flush().catch(() => queue.forEach(item => item.resolve(null))) }, 0)
  })
}
export function cachedSignedUrl(path: string, download = false) {
  const cached = signed.get(`${download ? 'dl' : 'view'}:${path}`)
  return cached && cached.expires > Date.now() ? cached.url : null
}

// ---------------------------------------------------------------------------
// Realtime
// ---------------------------------------------------------------------------
const watchers = new Map<string, { listeners: Set<(event: NoteEvent) => void>; close: () => void }>()
export function watchNotes(userId: string, callback: (event: NoteEvent) => void) {
  let watcher = watchers.get(userId)
  if (!watcher) {
    const listeners = new Set<(event: NoteEvent) => void>()
    const dispatch = (event: NoteEvent) => listeners.forEach(listener => listener(event))
    const channel = client.channel(`pad:${userId}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notes', filter: `user_id=eq.${userId}` }, payload => dispatch({ type: 'INSERT', note: payload.new as Note }))
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'notes', filter: `user_id=eq.${userId}` }, payload => dispatch({ type: 'UPDATE', note: payload.new as Note }))
      // Supabase cannot filter DELETE events; consumers remove only IDs already in their own feed.
      .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'notes' }, payload => dispatch({ type: 'DELETE', id: payload.old.id as string }))
      .subscribe(status => { if (status === 'SUBSCRIBED') dispatch({ type: 'READY' }) })
    watcher = { listeners, close: () => { void client.removeChannel(channel) } }
    watchers.set(userId, watcher)
  }
  watcher.listeners.add(callback)
  return () => {
    const active = watchers.get(userId)
    active?.listeners.delete(callback)
    if (active && !active.listeners.size) { active.close(); watchers.delete(userId) }
  }
}

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------
export async function listKeys(): Promise<ApiKey[]> {
  const { data, error } = await client.from('api_keys').select('id, label, created_at, last_used_at, revoked_at').order('created_at', { ascending: false })
  if (error) throw error
  return data || []
}
export async function generateKey(label: string) {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const raw = 'pad_' + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw))
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  const { error } = await client.from('api_keys').insert({ label: label.trim() || 'Untitled key', key_hash: hash })
  if (error) throw error
  return raw
}
export async function revokeKey(id: string) {
  const { error } = await client.from('api_keys').update({ revoked_at: new Date().toISOString() }).eq('id', id)
  if (error) throw error
}
export function forgetSignedUrl(path: string, download = false) {
  signed.delete(`${download ? 'dl' : 'view'}:${path}`)
}

export function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
}
