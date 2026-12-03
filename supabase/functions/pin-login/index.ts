import { createClient } from 'npm:@supabase/supabase-js@2'

// Browsers call this function directly, so it answers CORS preflights.
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const reply = (status: number, body: object) => new Response(JSON.stringify(body), {
  status,
  headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
})

Deno.serve(async (request: Request) => {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
  if (request.method !== 'POST') return reply(405, { error: 'Method not allowed' })
  let pin: unknown
  try { pin = (await request.json())?.pin } catch { return reply(400, { error: 'Invalid JSON' }) }
  if (typeof pin !== 'string' || !/^[0-9]{4}$/.test(pin)) return reply(400, { error: 'PIN must be 4 digits' })

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  try {
    const { data: result, error } = await admin.rpc('pin_login', { p_pin: pin })
    if (error) return reply(500, { error: 'Unable to sign in' })
    if (result?.unset) return reply(409, { error: 'No PIN is set' })
    if (!result?.ok) {
      const retryAfter = typeof result?.retry_after === 'number' ? result.retry_after : null
      return reply(retryAfter ? 429 : 401, { error: 'Wrong PIN', retry_after: retryAfter })
    }
    const { data: user, error: userError } = await admin.auth.admin.getUserById(result.user_id)
    if (userError || !user.user?.email) return reply(500, { error: 'Unable to sign in' })
    // A magic-link token is never emailed here; the browser exchanges it for its
    // own session, so the session records that device's user agent and IP.
    const { data: link, error: linkError } = await admin.auth.admin.generateLink({ type: 'magiclink', email: user.user.email })
    if (linkError || !link.properties?.hashed_token) return reply(500, { error: 'Unable to sign in' })
    return reply(200, { token_hash: link.properties.hashed_token })
  } catch {
    return reply(500, { error: 'Unable to sign in' })
  }
})
