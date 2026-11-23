import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { PGlite } from '@electric-sql/pglite';
import { createBackend } from '../src/backend.ts';
import { loadConfig } from '../src/config.ts';
import { cleanLinkedInPost, linkedinContentHash } from '../src/linkedin/content.ts';
import { linkedinPublisher } from '../src/linkedin/publishing.ts';
import { downloadPostMedia } from '../src/linkedin/media.ts';

async function linkedinDatabase() {
  const db = new PGlite();
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls');
  for (const migration of (await readdir(new URL('../supabase/migrations/', import.meta.url))).sort()) {
    await db.exec(await readFile(new URL(`../supabase/migrations/${migration}`, import.meta.url), 'utf8'));
  }
  await db.exec('set role service_role');
  return db;
}

test('LinkedIn reservation enforces duplicate, cooldown, and daily limits per member', async t => {
  const db = await linkedinDatabase();
  t.after(() => db.close());
  await db.exec(`insert into public.linkedin_connection values (1, gen_random_uuid(), true, 'urn:li:person:fixture','Fixture','sealed',now()+interval '1 hour');
    insert into public.linkedin_drafts (generation,owner_phone,notes,status,claimed_at)
    select generation,'15550100001','test','publish',now() from public.linkedin_connection;`);
  const reserve = async (hash: string) => (await db.query<{ result: string }>(
    `select public.greenline_reserve_linkedin_post(id,generation,$1) as result from public.linkedin_drafts where status='publish'`, [hash],
  )).rows[0].result;
  const hash = linkedinContentHash('Example post', '123');
  assert.equal(hash, linkedinContentHash('example  POST', '123'));
  assert.equal(await reserve(hash), 'reserved');
  await db.exec(`update public.linkedin_drafts set status='published',published_at=now();
    insert into public.linkedin_drafts (generation,owner_phone,notes,status,claimed_at)
    select generation,'15550100001','next','publish',now() from public.linkedin_connection;`);
  assert.equal(await reserve(hash), 'duplicate');
  assert.match(await reserve('another-hash'), /^cooldown:15$/);
  await db.exec(`update public.linkedin_drafts set published_at=now()-interval '2 hours' where status='published';
    insert into public.linkedin_drafts (generation,owner_phone,notes,status,published_at,publisher_urn)
    select generation,'15550100001','previous','published',now()-interval '2 hours',linkedin_member_urn
    from public.linkedin_connection cross join generate_series(1,4);`);
  assert.equal(await reserve('another-hash'), 'daily_limit');
});

test('LinkedIn sanitizer strips bait and links and is stable when checked again before publication', () => {
  const clean = cleanLinkedInPost('COMMENT YES BELOW\nTODAY we repaired a heat pump. https://bad.test/path\n#viral #followforfollow #hvac #HeatPump #Service #Lyon #Installation #Extra', true);
  assert.match(clean, /Today we repaired a heat pump/);
  assert.doesNotMatch(clean, /followforfollow|viral|https|#Extra|comment yes/i);
  assert.equal(clean.match(/#/g)?.length, 5);
  assert.equal(cleanLinkedInPost(clean), clean);
});

test('WhatsApp media rejects oversized and unsupported uploads before downloading their binary', async () => {
  const cases = [
    { mime_type: 'video/mp4', file_size: 41 * 1024 * 1024, message: /MP4.*40 MB/ },
    { mime_type: 'video/webm', file_size: 1024, message: /MOV and WebM require video conversion/ },
    { mime_type: 'application/zip', file_size: 1024, message: /Unsupported attachment/ },
  ];
  for (const fixture of cases) {
    const requested: string[] = [];
    await assert.rejects(downloadPostMedia({ graphVersion: 'v23.0', accessToken: 'fictional', phoneNumberId: '1' }, '123',
      async input => {
        requested.push(String(input));
        return Response.json({ ...fixture, url: 'https://lookaside.fbsbx.com/fixture' });
      }), fixture.message);
    assert.deepEqual(requested, ['https://graph.facebook.com/v23.0/123']);
  }
});

test('LinkedIn waits for video and PDF media readiness and uses the supported post endpoints', async () => {
  const calls: string[] = [];
  let videoState = 'PROCESSING';
  const client = linkedinPublisher(async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    switch (path) {
      case '/v2/assets':
        const registration = JSON.parse(String(init?.body)).registerUploadRequest;
        assert.deepEqual(registration.recipes, ['urn:li:digitalmediaRecipe:feedshare-video']);
        assert.deepEqual(registration.supportedUploadMechanism, ['SINGLE_REQUEST_UPLOAD']);
        assert.equal(registration.fileSize, 1);
        return Response.json({ value: { asset: 'urn:li:digitalmediaAsset:video', uploadMechanism: {
          'com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest': { uploadUrl: 'https://api.linkedin.com/binary' },
        } } });
      case '/rest/documents': return Response.json({ value: { document: 'urn:li:document:pdf', uploadUrl: 'https://www.linkedin.com/binary' } });
      case '/binary':
        assert.equal(init?.method, 'PUT');
        return new Response(null, { status: 201 });
      case '/v2/assets/video': {
        const status = videoState;
        if (status === 'PROCESSING') videoState = 'AVAILABLE';
        return Response.json({ recipes: [{ recipe: 'urn:li:digitalmediaRecipe:feedshare-video', status }] });
      }
      case '/rest/documents/urn%3Ali%3Adocument%3Apdf': return Response.json({ status: 'AVAILABLE' });
      case '/v2/ugcPosts':
        assert.equal(JSON.parse(String(init?.body)).specificContent['com.linkedin.ugc.ShareContent'].shareMediaCategory, 'VIDEO');
        break;
      case '/rest/posts':
        assert.equal(new Headers(init?.headers).get('linkedin-version'), '202609');
        assert.equal(JSON.parse(String(init?.body)).content.media.id, 'urn:li:document:pdf');
        break;
      default: assert.fail('Unexpected path ' + path);
    }
    return new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:fixture' } });
  });
  const member = { generation: 'fixture', linkedin_member_urn: 'urn:li:person:fixture', linkedin_member_name: 'Fixture',
    linkedin_expires_at: '2099-01-01', token: 'fictional' };
  const video = { type: 'video' as const, bytes: new Uint8Array([1]), mime: 'video/mp4', filename: 'video.mp4' };
  const pdf = { type: 'document' as const, bytes: new Uint8Array([2]), mime: 'application/pdf', filename: 'file.pdf' };
  await client.publish(member, 'Video draft', await client.upload(member, video));
  await client.publish(member, 'Document draft', await client.upload(member, pdf));
  videoState = 'PROCESSING_FAILED';
  await assert.rejects(client.upload(member, video), /H.264 MP4/);
  assert.equal(calls.filter(path => path === '/v2/ugcPosts' || path === '/rest/posts').length, 2);
});

test('LinkedIn SQL prevents drafts during email revisions and deduplicates recorded WhatsApp messages', async t => {
  const db = await linkedinDatabase();
  t.after(() => db.close());
  await db.exec(`
    insert into public.linkedin_connection values (1, gen_random_uuid(), true, 'urn:li:person:fixture', 'Fixture', 'sealed', now() + interval '1 hour');
    insert into public.incoming_emails (gmail_message_id,gmail_thread_id,sender,subject,body,received_at)
      values ('gmail-fixture','thread-fixture','client@example.test','Fixture','Test',now());
    insert into public.draft_versions (email_id,version,recipient,subject,body)
      select id,1,sender,subject,body from public.incoming_emails;
    insert into public.owner_decisions (draft_version_id,whatsapp_message_id,action)
      select id,'email-edit','edit' from public.draft_versions;
  `);
  const event = async (id: string, action: string, text: string, media: string | null = null) =>
    (await db.query<{ result: string }>(`select public.greenline_linkedin_event($1,'15550100001',$2,null,null,$3,$4) as result`,
      [id, action, text, media])).rows[0].result;
  assert.equal(await event('email-text', 'text', 'post: a note'), 'ignored');
  assert.equal(await event('email-photo', 'image', 'photo', '123'), 'duplicate');
  assert.deepEqual((await db.query('select id from public.linkedin_drafts')).rows, []);
  await db.exec(`insert into public.draft_versions (email_id,version,recipient,subject,body)
    select email_id,2,recipient,subject,'Updated' from public.draft_versions;`);
  assert.equal(await event('question', 'text', 'post status today?'), 'ignored');
  assert.equal(await event('new-note', 'text', 'post: a note'), 'recorded');
  assert.equal(await event('new-note', 'text', 'post: a note'), 'duplicate');
  assert.deepEqual((await db.query('select notes from public.linkedin_drafts')).rows, [{ notes: 'a note' }]);
});

test('LinkedIn OAuth and signed WhatsApp drafts, photo uploads, revisions, and publishing', async t => {
  const db = await linkedinDatabase();
  const config = loadConfig({
    APP_BASE_URL: 'http://localhost:3000', LINKEDIN_CLIENT_ID: 'test-client', LINKEDIN_CLIENT_SECRET: 'test-secret',
    SUPABASE_URL: 'https://greenlinetest.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_fictional',
    GMAIL_OWNER_PASSWORD: 'test-owner', GEMINI_API_KEY: 'fictional-gemini', LLM_PROVIDER: 'stub',
    META_APP_SECRET: 'test-meta', WHATSAPP_VERIFY_TOKEN: 'test-verify', WHATSAPP_PHONE_NUMBER_ID: '12345',
    WHATSAPP_OWNER_ID: '15550100001', WHATSAPP_ACCESS_TOKEN: 'test-whatsapp',
    MORNING_BRIEF_LANGUAGE: 'en',
  });
  const cards: { body: { text: string }; action: { buttons: { reply: { id: string; title: string } }[] } }[] = [];
  const receipts: string[] = [];
  const storedMedia = new Map<string, Uint8Array>();
  const posts: { specificContent: { 'com.linkedin.ugc.ShareContent': { shareMediaCategory: string; shareCommentary: { text: string } } } }[] = [];
  let multimodal = 0;
  let exchanges = 0;
  let oauthFailure: 'token' | 'userinfo' | undefined;
  let uploadFailed = false;
  const fixtures = ['First installation #HVAC #HeatPump #Lyon', 'Revised installation #HVAC #HeatPump #Lyon',
    'Pompe à chaleur #Chauffage #Installation #Lyon', 'Ventilation #Chauffage #Installation #Lyon',
    'Cancelled draft #HVAC #Lyon #Service', 'Voice update #HVAC #Lyon #Service'];
  let drafted = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    if (url.hostname === 'www.linkedin.com') {
      assert.equal(url.pathname, '/oauth/v2/accessToken');
      const body = new URLSearchParams(String(init?.body));
      assert.equal(body.get('code'), 'fictional-code');
      assert.equal(body.get('redirect_uri'), 'http://localhost:3000/oauth/linkedin/callback');
      exchanges++;
      if (oauthFailure === 'token') return new Response('private provider details', { status: 400 });
      return Response.json({ access_token: 'fictional-linkedin-token', expires_in: 3600 });
    }
    if (url.hostname === 'api.linkedin.com') {
      assert.equal(headers.get('authorization'), 'Bearer fictional-linkedin-token');
      if (url.pathname === '/v2/userinfo') {
        if (oauthFailure === 'userinfo') return new Response('private provider details', { status: 403 });
        return Response.json({ sub: 'fictional-person', name: 'Example & Owner' });
      }
      if (url.pathname === '/v2/assets') {
        assert.equal(url.searchParams.get('action'), 'registerUpload');
        return Response.json({ value: { asset: 'urn:li:digitalmediaAsset:fixture',
          uploadMechanism: { 'com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest': { uploadUrl: 'https://api.linkedin.com/mediaUpload/fixture' } },
        } });
      }
      if (url.pathname === '/mediaUpload/fixture') {
        assert.equal(method, 'PUT');
        assert.equal(headers.get('content-type'), 'image/png');
        return new Response(null, { status: uploadFailed ? 502 : 201 });
      }
      assert.equal(url.pathname, '/v2/ugcPosts');
      assert.equal(headers.get('x-restli-protocol-version'), '2.0.0');
      const payload = JSON.parse(String(init?.body));
      assert.equal(payload.author, 'urn:li:person:fictional-person');
      assert.equal(payload.visibility['com.linkedin.ugc.MemberNetworkVisibility'], 'PUBLIC');
      posts.push(payload);
      return new Response(null, { status: 201, headers: { 'x-restli-id': 'urn:li:share:' + posts.length } });
    }
    if (url.hostname === 'generativelanguage.googleapis.com') {
      assert.equal(headers.get('x-goog-api-key'), 'fictional-gemini');
      const [text, image] = JSON.parse(String(init?.body)).contents[0].parts;
      if (image) {
        assert.equal(image.inlineData.mimeType, drafted === 5 ? 'audio/ogg' : 'image/png');
        assert.equal(image.inlineData.data, 'AQID');
        multimodal++;
      }
      if (drafted === 1) assert.equal(JSON.parse(text.text).revision.instruction, 'Mention the installation.');
      return Response.json({ candidates: [{ finishReason: 'STOP', content: {
        parts: [{ text: JSON.stringify({ post: fixtures[drafted++], language: 'en' }) }],
      } }] });
    }
    if (url.hostname === 'graph.facebook.com') {
      if (!url.pathname.endsWith('/messages')) {
        return Response.json({ mime_type: url.pathname.endsWith('/4322') ? 'audio/ogg; codecs=opus' : 'image/png',
          file_size: 3, url: 'https://lookaside.fbsbx.com/fixture' });
      }
      const body = JSON.parse(String(init?.body));
      assert.equal(body.to, config.whatsapp?.ownerId);
      const id = body.type === 'interactive' ? 'card-' + cards.push(body.interactive) : 'receipt-' + receipts.push(body.text.body);
      return Response.json({ messages: [{ id: 'wamid.' + id }] });
    }
    if (url.hostname === 'lookaside.fbsbx.com') return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } });
    assert.equal(url.hostname, 'greenlinetest.supabase.co');
    if (url.pathname === '/storage/v1/bucket/linkedin-pending-media') return Response.json({ public: false });
    if (url.pathname.startsWith('/storage/v1/object/')) {
      const id = url.pathname.split('/').at(-1)!;
      if (method === 'GET') return new Response(Buffer.from(storedMedia.get(id)!));
      if (method === 'DELETE') for (const prefix of JSON.parse(String(init?.body)).prefixes) storedMedia.delete(prefix);
      if (method === 'POST') storedMedia.set(id, new Uint8Array(init?.body as Uint8Array));
      return Response.json({});
    }
    if (method === 'HEAD') return new Response(null, { status: 200 });
    const table = url.pathname.split('/').at(-1);
    if (url.pathname.endsWith('/greenline_whatsapp_inbound')) return Response.json(true);
    if (url.pathname.endsWith('/greenline_whatsapp_window')) return Response.json(new Date().toISOString());
    if (table === 'owner_recipients' || table === 'alert_preferences' || table === 'greenline_expire_deliveries') return Response.json([]);
    if (table === 'greenline_alert_snapshot') return Response.json({ pendingEmail: 0, pendingLinkedin: 0, answered: 0, published: 0, nudges: [] });
    if (table === 'greenline_claim_delivery') return Response.json(null);
    if (table === 'greenline_owner_event') return Response.json('ignored');
    if (table === 'greenline_reserve_linkedin_post') return Response.json('reserved');
    if (table === 'whatsapp_chat_messages') return new Response(null, { status: 204 });
    if (table === 'greenline_claim_whatsapp_chat' || table === 'greenline_email_edit_context' || table === 'greenline_owner_event') {
      return Response.json(table === 'greenline_owner_event' ? 'ignored' : null);
    }
    if (table === 'greenline_linkedin_event') {
      const args = JSON.parse(String(init?.body));
      const { rows } = await db.query('select public.greenline_linkedin_event($1,$2,$3,$4,$5,$6,$7) as result',
        [args.p_message_id, args.p_owner, args.p_action, args.p_context, args.p_version, args.p_text, args.p_media]);
      return Response.json((rows[0] as { result: string }).result);
    }
    if (table === 'linkedin_connection') {
      if (method === 'GET') {
        const columns = url.searchParams.get('select') === null ? '*' : 'generation,linkedin_member_urn,linkedin_member_name,linkedin_expires_at';
        return Response.json((await db.query(`select ${columns} from public.linkedin_connection`)).rows);
      }
      if (method === 'DELETE') {
        await db.exec('delete from public.linkedin_connection');
        return Response.json([]);
      }
      const body = JSON.parse(String(init?.body));
      await db.query(`insert into public.linkedin_connection values (1,$1,true,$2,$3,$4,$5)`,
        [body.generation, body.linkedin_member_urn, body.linkedin_member_name, body.linkedin_access_token, body.linkedin_expires_at]);
      return new Response(null, { status: 204 });
    }
    assert.equal(table, 'linkedin_drafts');
    if (method === 'GET' && url.searchParams.has('media_storage_path')) return Response.json([]);
    if (method === 'GET') return Response.json((await db.query(`select * from public.linkedin_drafts where claimed_at is null
      and (status in ('draft','prompt','revise','publish','reject') or (status='review' and card_id is null))
      order by updated_at limit 1`)).rows);
    const body = JSON.parse(String(init?.body));
    const entries = Object.entries(body);
    const parameters = entries.map(([, value]) => value);
    const assignments = entries.map(([key], index) => `${key}=$${index + 1}`);
    const filters = [...url.searchParams].map(([key, filter]) => {
      if (filter === 'is.null') return `${key} is null`;
      if (filter.startsWith('in.')) {
        parameters.push(filter.slice(4, -1).split(','));
        return `${key} = any($${parameters.length}::text[])`;
      }
      parameters.push(filter.slice(3));
      return `${key} ${filter.startsWith('lt.') ? '<' : '='} $${parameters.length}`;
    });
    return Response.json((await db.query(`update public.linkedin_drafts set ${assignments.join(',')}
      where ${filters.join(' and ')} returning *`, parameters)).rows);
  };

  const server = createBackend(config, { transport, pollIntervalMs: 1000 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await db.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (path: string, cookie = '') => fetch(base + path, { redirect: 'manual', headers: { Cookie: cookie } });
  const post = (path: string, data: Record<string, string>, cookie = '') => fetch(base + path, {
    method: 'POST', body: new URLSearchParams(data), redirect: 'manual', headers: { Cookie: cookie },
  });
  assert.equal((await get('/oauth/linkedin/start')).headers.get('location'), '/login');
  const session = (await post('/login', { password: 'test-owner' })).headers.get('set-cookie')!.split(';')[0];
  const disconnected = await (await get('/dashboard', session)).text();
  assert.match(disconnected, /Connect LinkedIn/);
  const csrf = /name="csrf" value="([^"]+)"/.exec(disconnected)![1];
  const warnings: unknown[][] = [];
  const warn = t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args));
  const oauth = await get('/oauth/linkedin/start', session);
  const consent = new URL(oauth.headers.get('location')!);
  assert.equal(consent.searchParams.get('scope'), 'openid profile w_member_social');
  const stateCookie = oauth.headers.get('set-cookie')!;
  for (const attribute of [/; Path=\/(?:;|$)/, /; Max-Age=600(?:;|$)/, /; HttpOnly/, /; SameSite=Lax/]) {
    assert.match(stateCookie, attribute);
  }
  assert.doesNotMatch(stateCookie, /; Secure/);
  const secureOAuth = await fetch(base + '/oauth/linkedin/start', {
    redirect: 'manual', headers: { Cookie: session, 'X-Forwarded-Proto': 'https' },
  });
  assert.match(secureOAuth.headers.get('set-cookie')!, /; Secure/);
  const cookies = session + '; ' + stateCookie.split(';')[0];
  const callback = '/oauth/linkedin/callback?code=fictional-code&state=';
  const callbackUrl = callback + consent.searchParams.get('state');
  for (const cancellation of ['user_cancelled_authorize', 'user_cancelled_login']) {
    const response = await get('/oauth/linkedin/callback?error=' + cancellation, session);
    assert.equal(response.headers.get('location'), '/dashboard');
    assert.ok(response.headers.getSetCookie().some(cookie => cookie.includes('Path=/;') && cookie.includes('Expires=')));
  }
  assert.equal(warnings.length, 0);
  assert.equal((await get(callbackUrl, session)).headers.get('location'), '/dashboard?error=linkedin_oauth');
  assert.equal((await get(callback + 'wrong', cookies)).headers.get('location'), '/dashboard?error=linkedin_oauth');
  assert.equal(exchanges, 0);
  for (const stage of ['token', 'userinfo'] as const) {
    oauthFailure = stage;
    assert.equal((await get(callbackUrl, cookies)).headers.get('location'), '/dashboard?error=linkedin_oauth');
  }
  oauthFailure = undefined;
  assert.deepEqual(warnings.map(([, details]) => details), [
    { stage: 'missing_state' }, { stage: 'state_mismatch' },
    { stage: 'token_exchange_http_400' }, { stage: 'userinfo_http_403' },
  ]);
  warn.mock.restore();
  const callbacks = await Promise.all([get(callbackUrl, cookies), get(callbackUrl, cookies)]);
  assert.deepEqual(callbacks.map(response => response.headers.get('location')).sort(), ['/dashboard', '/dashboard?connected=linkedin']);
  assert.equal((await get(callbackUrl, session)).headers.get('location'), '/dashboard');
  assert.equal((await get(callbackUrl, cookies)).headers.get('location'), '/dashboard');
  assert.equal(exchanges, 3);
  const stored = (await db.query<{ linkedin_access_token: string }>('select linkedin_access_token from public.linkedin_connection')).rows[0];
  assert.ok(stored.linkedin_access_token);
  assert.notEqual(stored.linkedin_access_token, 'fictional-linkedin-token');
  const staleFlash = await (await get('/dashboard?error=linkedin_oauth', session)).text();
  assert.match(staleFlash, /Connected as Example &amp; Owner/);
  assert.doesNotMatch(staleFlash, /LinkedIn could not be updated/);
  const dashboardScript = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(staleFlash)![1];
  for (const query of ['', '?section=apps', '?error=linkedin_oauth', '?connected=linkedin', '?disconnected=google', '?brief_sent=calendar']) {
    const replacements: string[] = [];
    runInNewContext(dashboardScript, {
      URLSearchParams,
      window: { location: { search: query }, history: { replaceState: (_state: object, _title: string, path: string) => replacements.push(path) } },
      document: { querySelectorAll: () => [], getElementById: () => null },
    });
    assert.deepEqual(replacements, ['', '?section=apps'].includes(query) ? [] : ['/dashboard']);
  }

  const waitFor = async (check: () => boolean | Promise<boolean>) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (await check()) return;
      await delay(20);
    }
    assert.fail('LinkedIn workflow did not reach expected state');
  };
  async function webhook(message: object, from = config.whatsapp?.ownerId) {
    const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: '12345' }, messages: [{ from, ...message }],
    } }] }] });
    const signature = createHmac('sha256', 'test-meta').update(body).digest('hex');
    return (await fetch(base + '/webhooks/whatsapp', {
      method: 'POST', body, headers: { 'X-Hub-Signature-256': 'sha256=' + signature },
    })).status;
  }
  const text = (id: string, body: string) => webhook({ id, type: 'text', text: { body } });
  const tap = (index: number, title: string, id: string, context = `wamid.card-${index + 1}`) => webhook({
    id, type: 'interactive', context: { id: context }, interactive: { type: 'button_reply',
      button_reply: { id: cards[index].action.buttons.find(item => item.reply.title === title)!.reply.id } },
  });
  async function cardAndStored(count: number) {
    await waitFor(async () => cards.length === count && (await db.query(`select id from public.linkedin_drafts where card_id=$1`,
      ['wamid.card-' + count])).rows.length === 1);
  }
  assert.equal(await text('text-post', 'PoSt: Heat pump installed in Lyon.'), 200);
  await cardAndStored(1);
  await text('text-post', 'PoSt: Heat pump installed in Lyon.');
  await tap(0, 'Publish', 'wrong-context', 'wamid.wrong');
  assert.equal(posts.length, 0);
  await tap(0, 'Edit', 'edit-post');
  await waitFor(async () => (await db.query("select id from public.linkedin_drafts where status='awaiting_edit'")).rows.length === 1);
  await text('revision', 'Mention the installation.');
  await cardAndStored(2);
  await tap(0, 'Publish', 'stale-publish');
  await tap(1, 'Publish', 'publish-post');
  await waitFor(() => receipts.includes('✅ *Published to LinkedIn!* Your post is now live.'));
  await tap(1, 'Publish', 'publish-post');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].specificContent['com.linkedin.ugc.ShareContent'].shareCommentary.text, cleanLinkedInPost(fixtures[1]));
  assert.equal(posts[0].specificContent['com.linkedin.ugc.ShareContent'].shareMediaCategory, 'NONE');
  for (const index of [2, 3]) {
    uploadFailed = index === 3;
    await webhook({ id: 'photo-' + index, type: 'image', image: { id: '4321', caption: 'Installation terminée.' } });
    await cardAndStored(index + 1);
    await tap(index, 'Publish', 'publish-photo-' + index);
    await waitFor(() => receipts.filter(value => value.startsWith('✅ *Published to LinkedIn')).length === index);
    assert.equal(posts[index - 1].specificContent['com.linkedin.ugc.ShareContent'].shareMediaCategory, index === 2 ? 'IMAGE' : 'NONE');
  }
  assert.equal(multimodal, 2);
  assert.equal(storedMedia.size, 0);
  assert.equal(posts.length, 3);
  await text('reject-draft', 'linkedin: this draft should be discarded');
  await cardAndStored(5);
  await tap(4, 'Reject', 'reject-post');
  await waitFor(() => receipts.includes('🗑️ *Draft discarded.* Nothing was sent.'));
  assert.equal(posts.length, 3);
  await webhook({ id: 'voice-note', type: 'audio', audio: { id: '4322', voice: true } });
  await cardAndStored(6);
  assert.match(cards[5].body.text, /Voice note used to draft a text-only post/);
  await tap(5, 'Publish', 'publish-voice-note');
  await waitFor(() => posts.length === 4 && storedMedia.size === 0);
  assert.equal(posts[3].specificContent['com.linkedin.ugc.ShareContent'].shareMediaCategory, 'NONE');
  const disconnect = '/dashboard/integrations/linkedin/disconnect';
  assert.equal((await post(disconnect, {}, session)).status, 403);
  assert.equal((await post(disconnect, { csrf }, session)).headers.get('location'), '/dashboard?disconnected=linkedin');
  assert.deepEqual((await db.query('select * from public.linkedin_connection')).rows, []);
  assert.match(await (await get('/dashboard', session)).text(), /Connect LinkedIn/);
  await text('after-disconnect', 'post: should be ignored');
  await webhook({ id: 'photo-after-disconnect', type: 'document', document: { id: '4321' } });
  assert.ok(receipts.some(text => text.includes('Connect LinkedIn') && text.includes('/dashboard')));
  assert.equal((await db.query('select id from public.linkedin_drafts')).rows.length, 5);
});
