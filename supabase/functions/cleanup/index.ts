import { createClient } from 'npm:@supabase/supabase-js@2'

// Called every 10 minutes by the pad-cleanup pg_cron job. Removes the files of
// expired messages (and abandoned uploads) through the Storage API, so the bytes
// are really deleted, then deletes the expired messages.
const reply = (status: number, body: object) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
})

Deno.serve(async (request: Request) => {
  if (request.method !== 'POST') return reply(405, { error: 'Method not allowed' })
  const expected = Deno.env.get('CLEANUP_KEY')
  if (!expected || request.headers.get('x-cleanup-key') !== expected) return reply(401, { error: 'Unauthorized' })
  const client = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const cutoff = new Date().toISOString()
  const { data: files, error } = await client.rpc('expired_files', { p_cutoff: cutoff })
  if (error) return reply(500, { error: 'Unable to list expired files' })
  const paths = (files as { path: string }[]).map(row => row.path)
  for (let index = 0; index < paths.length; index += 100) {
    const { error: removeError } = await client.storage.from('pad').remove(paths.slice(index, index + 100))
    // Keep the messages if their files could not be removed; the next run retries.
    if (removeError) return reply(500, { error: 'Unable to remove files' })
  }
  const { data: removed, error: deleteError } = await client.rpc('delete_expired_notes', { p_cutoff: cutoff })
  if (deleteError) return reply(500, { error: 'Unable to delete messages' })
  return reply(200, { files: paths.length, messages: removed })
})
