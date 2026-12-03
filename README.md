# pad

A personal, single-user live bucket: messages and files last 24 hours unless pinned. PIN login, file and image attachments, device management, device-local drafts, and an iOS share-sheet endpoint. **Send** (Ctrl/Cmd+Enter) posts a message; **Edit** loads its text into the composer and updates the same message when sent. Edited messages move to the bottom, keeping their ID and creation time. Built with React, Vite, and Supabase; installable as a PWA.

## Local development

```sh
npm install
cp .env.example .env.local
# Fill in the two VITE_* variables.
npm run dev
```

`npm run build` runs TypeScript and builds the SPA and service worker. Only the public anon/publishable key belongs in frontend environment variables; never use the service-role key there.

## Supabase setup

1. Create a Supabase project. In Authentication → Users, create the single owner with an email such as `pad@example.com` and a long generated password you never need to type (sign-in uses the PIN). Confirm the email when creating the user.
2. Disable **Allow new users to sign up** in Authentication settings. Keep the email provider enabled; PIN sign-in exchanges a one-time magic-link token that is never emailed. Do not create other users: authorization isolates each authenticated user's data; single-user access relies on having only the owner account and closed signups.
3. Install the Supabase CLI, log in, and apply the migration:

   ```sh
   supabase link --project-ref YOUR_PROJECT_REF
   supabase db push
   ```

4. Deploy the functions:

   ```sh
   supabase functions deploy append
   supabase functions deploy pin-login
   supabase functions deploy cleanup
   ```

   `supabase/config.toml` sets `verify_jwt = false` for all three: `append` authenticates `x-pad-key`, `pin-login` checks the PIN, and `cleanup` checks a shared key. Set up that key once (it is not stored in the repo):

   ```sh
   KEY=$(openssl rand -hex 32)
   supabase secrets set CLEANUP_KEY="$KEY"
   supabase db query --linked "select vault.create_secret('https://YOUR_PROJECT_REF.supabase.co', 'pad_project_url'); select vault.create_secret('$KEY', 'pad_cleanup_key');"
   ``` Supabase supplies `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to hosted functions. The service-role-only database RPC cannot be called by browser clients.
5. Set the PIN. From a device that is still signed in, open the menu → **PIN**. Otherwise run this in the SQL editor:

   ```sql
   select pad_private.set_pin_for_email('pad@example.com', '1234');
   ```

6. Sign in and open the menu → API key. Generate and copy a key; only its SHA-256 hash is stored. Revoke keys from this panel when no longer needed.

Apply all timestamped migrations in order. For an existing installation, run `supabase db push`, then deploy both functions. `20261203000000_pad_files_pin_sessions.sql` adds the private `pad` storage bucket (50 MB per file), attachment RPCs, the PIN table and lockout, and session checks on every policy; it removes search. RLS keeps rows owner-only and permits updates to owned content. Feed and search include attachment metadata for a future UI. Feed pagination includes timestamp ties at page boundaries to avoid skipped messages. Realtime publishes message inserts, updates, and deletes.

## Vercel

Import this repository into Vercel using its Vite preset (`npm run build`, output `dist`). Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` for the desired environments, then deploy. Add `pad.makro.ca` to the project's domains. Create the `pad` CNAME in the `makro.ca` DNS zone using the target Vercel shows for that domain, and wait for verification and HTTPS. `vercel.json` rewrites SPA paths to `/index.html`.

## Install as an app

On iPhone, open `https://pad.makro.ca` in Safari, then Share → **Add to Home Screen**. On desktop/Android, use the browser's install action. The manifest provides standalone display and grey theme/background colors. PNG icons (192, 512, maskable 512, and Apple 180) are included. To regenerate them:

```sh
npm run icons
```

`public/icons/favicon.svg` is the vector icon. The white collection glyph is Bootstrap Icons **collection-fill**, licensed under [MIT](https://github.com/twbs/icons/blob/main/LICENSE). It uses 58% of regular icons and 48% of the maskable icon. The rasterizer uses the development dependency `@resvg/resvg-js`.

The service worker auto-updates and precaches only the app shell and icons. Supabase requests remain network-only; messages are not cached for offline browsing. The unsent draft is stored per user on this device when localStorage is available. Frontend Supabase calls live in `src/data/index.ts`; the append Edge Function owns its server-side calls.

## iOS Shortcut

1. Create a new Shortcut named **Pad**.
2. Enable **Show in Share Sheet** and accept **Text** and **URLs**.
3. Add **Get Contents of URL**:
   - URL: `https://YOUR_PROJECT_REF.supabase.co/functions/v1/append` (also shown in the API key panel).
   - Method: **POST**.
   - Header: `x-pad-key` = your generated key.
   - Request Body: **JSON**, with key `text` = **Shortcut Input**. Use a Text action first if the shared item needs conversion to a string.
4. Add **Show Notification** with **Added to pad**.
5. Share some text or a URL to **Pad** and check the feed.

For photos and files, make a second Shortcut, **Pad file**, that accepts **Images** and **Files** in the share sheet. Use the same URL, method and header, but set Request Body to **Form** with a **File** field named `file` = **Shortcut Input** (and optionally a Text field `text`). Up to 10 `file` fields, 50 MB each, are accepted.

Test the endpoint from a terminal:

```sh
curl --fail-with-body 'https://YOUR_PROJECT_REF.supabase.co/functions/v1/append' \
  -H 'x-pad-key: pad_YOUR_KEY' \
  -H 'Content-Type: application/json' \
  --data '{"text":"Hello from the share sheet"}'
```

Each call creates a new message. `multipart/form-data` with `file` fields attaches files; the function name, URL, authentication, limits, and response remain compatible with existing Shortcuts. It also accepts `Content-Type: text/plain`. Trailing whitespace is trimmed; empty text is rejected, and text is capped at 100,000 Unicode characters. Responses never include note contents.

## Behavior and verification

The composer is local to each device and restores its unsent text from localStorage. Send keeps the text while pending and disables editing; success clears it and immediately adds the returned message to the feed, de-duplicating its Realtime arrival. Failure keeps the text and offers Retry. Blank text cannot be sent.

Edit marks the original card and loads its full text. If the composer has text, choose **Send draft first**, **Discard draft**, or **Cancel**. Canceling edit clears the composer and leaves the original untouched. Messages appear oldest to newest, with older pages loaded at the top; updates move to the bottom and deletes remove the card. Focus and returning to a visible tab refresh the feed. New arrivals scroll down only when already near the bottom; otherwise use **Latest ↓**. Cards over 12 lines collapse with Show more/less; Copy always copies the full content. Delete asks for confirmation.

The composer is the only text field in the app. The shell is sized to the visual viewport, so the on-screen keyboard shrinks the feed instead of covering the composer. Attach files with **+ File**, paste, or drag and drop. Images show inline (tap to open full size); other files show as download rows. Files are stored privately and shown through signed URLs that last one hour.

## Expiry and pinning

Every message, with its files, is deleted 24 hours after it was sent or last edited. Pinned messages are kept until unpinned, and unpinning gives a message a fresh 24 hours. Cards show the time left, highlighted in the last hour, and the pin button sits next to Copy. The feed hides expired messages immediately. Every 10 minutes the `pad-cleanup` pg_cron job calls the `cleanup` function through pg_net. The function deletes expired files through the Storage API, so the stored bytes are freed, then deletes the messages. It also removes uploads more than a day old that never became part of a message. Messages that existed before expiry was introduced were pinned by the migration.

## PIN and devices

The login screen is a 4-digit keypad, so no keyboard appears. The `pin-login` function checks the bcrypt-hashed PIN. After four wrong tries, each further attempt locks out for 30 s, doubling up to one hour, on every device and IP. Someone guessing can keep you locked out, but devices that are already signed in are unaffected.

Every table policy, storage policy and RPC requires the caller's auth session to still exist. **Devices** lists signed-in sessions; **Sign out all other devices** and **Sign out everywhere** remove sessions, and a removed device loses access immediately. Unlike standard Supabase behaviour, it does not wait for its access token to expire. A removed device returns to the PIN screen the next time it is focused or makes a request. Signed image URLs it already fetched stay valid for up to an hour. The background uses a fixed dot grid.

`npm run build` type-checks and builds. The migrations and RPCs were exercised against PGlite with stubbed `auth`/`storage` schemas. Edge Functions and the UI on a real iPhone need checking after deploying.
