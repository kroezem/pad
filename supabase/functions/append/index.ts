import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2'

const MAX_FILE_BYTES = 50 * 1024 * 1024
const MAX_FILES = 10

const reply = (status: number, body: object) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
})

// Keep the original name readable but safe as a storage object key.
const safeName = (name: string) =>
  name.normalize('NFKD').replace(/[^\w.\- ]+/g, '').replace(/\s+/g, '-').replace(/^\.+/, '').slice(-120) || 'file'

async function readText(request: Request, type: string) {
  // Bound the body while streaming; JSON escaping can use six bytes per character.
  const reader = request.body?.getReader()
  if (!reader) return { error: reply(400, { error: 'Text is required' }) }
  const chunks: Uint8Array[] = []
  let bytes = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.length
    if (bytes > 650_000) {
      await reader.cancel()
      return { error: reply(413, { error: 'Text is too long' }) }
    }
    chunks.push(value)
  }
  const body = new Uint8Array(bytes)
  let offset = 0
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length }
  const raw = new TextDecoder().decode(body)
  if (type !== 'application/json') return { text: raw }
  try { return { text: JSON.parse(raw)?.text as unknown } } catch { return { error: reply(400, { error: 'Invalid JSON' }) } }
}

async function uploadFiles(client: SupabaseClient, userId: string, files: File[]) {
  const uploaded: { path: string; filename: string }[] = []
  for (const file of files) {
    const path = `${userId}/${crypto.randomUUID()}/${safeName(file.name)}`
    const { error } = await client.storage.from('pad').upload(path, file, {
      contentType: file.type || 'application/octet-stream', upsert: false,
    })
    if (error) {
      if (uploaded.length) await client.storage.from('pad').remove(uploaded.map(item => item.path))
      return null
    }
    uploaded.push({ path, filename: file.name || 'file' })
  }
  return uploaded
}

Deno.serve(async (request: Request) => {
  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } })
  }
  const key = request.headers.get('x-pad-key')
  if (!key || key.length > 256) return reply(401, { error: 'Unauthorized' })
  const client = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
    const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
    const { data: apiKey, error: keyError } = await client.from('api_keys')
      .select('id, user_id').eq('key_hash', hash).is('revoked_at', null).maybeSingle()
    if (keyError) return reply(500, { error: 'Unable to authenticate' })
    if (!apiKey) return reply(401, { error: 'Unauthorized' })

    const type = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    let text: unknown = ''
    let files: File[] = []
    if (type === 'multipart/form-data') {
      const length = Number(request.headers.get('content-length'))
      if (!length) return reply(411, { error: 'Content-Length is required' })
      if (length > MAX_FILE_BYTES * 2) return reply(413, { error: 'Upload is too large' })
      let form: FormData
      try { form = await request.formData() } catch { return reply(400, { error: 'Invalid form data' }) }
      text = form.get('text') ?? ''
      files = form.getAll('file').filter((value): value is File => value instanceof File && value.size > 0)
      if (files.length > MAX_FILES) return reply(413, { error: `At most ${MAX_FILES} files` })
      if (files.some(file => file.size > MAX_FILE_BYTES)) return reply(413, { error: 'File is too large' })
    } else if (type === 'application/json' || type === 'text/plain') {
      const result = await readText(request, type)
      if (result.error) return result.error
      text = result.text
    } else {
      return reply(415, { error: 'Use JSON, text/plain or multipart/form-data' })
    }
    if (typeof text !== 'string') return reply(400, { error: 'Text is required' })
    text = text.trimEnd()
    if (!text && !files.length) return reply(400, { error: 'Text or a file is required' })
    if (Array.from(text as string).length > 100_000) return reply(413, { error: 'Text is too long' })

    const uploaded = files.length ? await uploadFiles(client, apiKey.user_id, files) : []
    if (!uploaded) return reply(500, { error: 'Unable to upload' })
    const { error } = await client.rpc('insert_message_for_user', { p_user_id: apiKey.user_id, p_text: text, p_files: uploaded })
    if (error) {
      if (uploaded.length) await client.storage.from('pad').remove(uploaded.map(item => item.path))
      return reply(500, { error: 'Unable to append' })
    }
    const { error: usageError } = await client.from('api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', apiKey.id)
    if (usageError) console.error('Unable to update API key usage timestamp')
    return reply(200, { ok: true })
  } catch {
    return reply(500, { error: 'Unable to append' })
  }
})
