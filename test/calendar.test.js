import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';

process.env.TZ = 'America/Argentina/Buenos_Aires';

test('calendario de Publicaciones: cuenta por día y filtra al tocar un día', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-cal-'));
  const db = openDb(':memory:');
  const wa = {
    status: () => ({ state: 'open' }), isConnected: () => true, isPaused: () => false, startLink: async () => {}, logout: async () => {},
    resolveChannel: async () => ({ jid: '1@newsletter', name: 'Canal', invite: 'X' }),
  };
  const server = createApp({ db, wa, config: { uploadsDir: tmp, timezone: 'America/Argentina/Buenos_Aires', secureCookies: false, setupToken: 'tok' } }).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, url, { body, cookie } = {}) => {
    const res = await fetch(base + url, {
      method, redirect: 'manual',
      headers: { ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(cookie ? { cookie } : {}) },
      body: body ? new URLSearchParams(body) : undefined,
    });
    return { text: await res.text(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
  };
  const boss = (await req('POST', '/setup', { body: { username: 'jefe', password: 'secreto123', setup_token: 'tok' } })).cookie;
  await req('POST', '/numbers', { body: { label: 'N1' }, cookie: boss });
  await req('POST', '/numbers/1/channels', { body: { link: 'https://whatsapp.com/channel/A' }, cookie: boss });

  const pad = (n) => String(n).padStart(2, '0');
  const day = (offset) => { const d = new Date(); d.setDate(d.getDate() + offset); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  for (const [offset, text] of [[2, 'Post A'], [2, 'Post B'], [3, 'Post C'], [9, 'Post lejano']]) {
    await req('POST', '/posts', { body: { channel_id: '1', type: 'text', text, scheduled_at: `${day(offset)}T10:00` }, cookie: boss });
  }

  const page = (await req('GET', '/posts', { cookie: boss })).text;
  assert.match(page, /Próximos 7 días/);
  assert.match(page, /2 <span class="wd-long">publicaciones/, 'el día con dos publicaciones muestra 2');
  assert.match(page, /Post lejano/, 'sin día elegido se ven todas');

  const filtered = (await req('GET', `/posts?day=${day(2)}`, { cookie: boss })).text;
  assert.match(filtered, /Post A/);
  assert.match(filtered, /Post B/);
  assert.doesNotMatch(filtered, /Post C/);
  assert.match(filtered, /Mostrando solo el/);

  const next = (await req('GET', '/posts?week=1', { cookie: boss })).text;
  assert.match(next, /Volver a hoy/);
  assert.match(next, /1 <span class="wd-long">publicación/, 'la semana siguiente cuenta la publicación lejana');
});
