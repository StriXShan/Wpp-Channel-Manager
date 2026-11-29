import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';

process.env.TZ = 'America/Argentina/Buenos_Aires';
const MB = 1024 * 1024;

test('cupo de imágenes: 200 MB por cliente, avisa y deja subir de nuevo al borrar; el superadmin sin cupo', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-sto-'));
  const db = openDb(':memory:');
  const wa = { status: () => ({ state: 'open' }), isConnected: () => true, isPaused: () => false, hasSession: () => false, pause() {}, resume: async () => {},
    startLink: async () => {}, logout: async () => {}, resolveChannel: async () => ({ jid: '1@newsletter', name: 'Canal', invite: 'X' }) };
  const server = createApp({ db, wa, config: { uploadsDir: tmp, timezone: process.env.TZ, secureCookies: false, setupToken: 'tok' } }).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, url, { body, form, cookie } = {}) => {
    const res = await fetch(base + url, {
      method, redirect: 'manual',
      headers: { ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(cookie ? { cookie } : {}) },
      body: form || (body ? new URLSearchParams(body) : undefined),
    });
    return { res, text: await res.text(), cookie: res.headers.get('set-cookie')?.split(';')[0], location: decodeURIComponent(res.headers.get('location') || '') };
  };
  const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: 'red' } }).png().toBuffer();
  const upload = (cookie, field = 'images', url = '/library', extra = {}) => {
    const form = new FormData();
    form.append(field, new Blob([png], { type: 'image/png' }), 'foto.png');
    for (const [k, v] of Object.entries(extra)) form.append(k, v);
    return req('POST', url, { form, cookie });
  };
  // Simula imágenes que ya ocupan lugar (archivo real chiquito, tamaño anotado grande).
  const fill = (accountId, mb, inLibrary = 1) => {
    const name = `${Date.now()}-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}.png`;
    fs.writeFileSync(path.join(tmp, name), 'x');
    db.prepare('INSERT INTO uploads (name, account_id, created_at, title, in_library, size) VALUES (?, ?, 0, ?, ?, ?)').run(name, accountId, 'relleno', inLibrary, mb * MB);
    return name;
  };

  const boss = (await req('POST', '/setup', { body: { username: 'jefe', password: 'secreto123', setup_token: 'tok' } })).cookie;
  await req('POST', '/clients', { body: { name: 'Cliente', username: 'cli', password: 'secreto123', user_limit: '2', numbers_per_user: '2' }, cookie: boss });
  const acc = db.prepare("SELECT id FROM accounts WHERE name = 'Cliente'").get().id;
  const cli = (await req('POST', '/login', { body: { username: 'cli', password: 'secreto123' } })).cookie;

  // Con lugar, sube y anota el tamaño.
  assert.match((await upload(cli)).location, /Imagen guardada/);
  assert.ok(db.prepare('SELECT size FROM uploads WHERE account_id = ? AND title = ?').get(acc, 'foto').size > 0);
  assert.match((await req('GET', '/library', { cookie: cli })).text, /de 200 MB/);

  // Lleno: la biblioteca y el formulario de publicación rechazan y piden borrar.
  const big = fill(acc, 200);
  const rejected = await upload(cli);
  assert.match(rejected.location, /límite de 200 MB/);
  assert.match(rejected.location, /Borrá imágenes que ya no uses/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM uploads WHERE account_id = ? AND title = 'foto'").get(acc).n, 1);
  const fromPost = await upload(cli, 'image', '/posts', { type: 'image', scheduled_at: '2030-01-01T10:00' });
  assert.match(fromPost.location, /límite de 200 MB/);
  assert.equal(fs.readdirSync(tmp).filter((f) => f !== 'thumbs').length, 2, 'lo rechazado no queda en el disco');
  assert.match((await req('GET', '/library', { cookie: cli })).text, /Se llenó/);
  assert.match((await req('GET', '/plan', { cookie: cli })).text, /Lleno/);

  // Al borrar una imagen se libera lugar.
  await req('POST', `/library/${big}/delete`, { cookie: cli });
  assert.match((await upload(cli)).location, /Imagen guardada/);

  // El superadmin sube más allá del cupo; y se lo puede cambiar a mano a cada cliente.
  fill(1, 500);
  assert.match((await upload(boss)).location, /Imagen guardada/);
  await req('POST', `/clients/${acc}/rename`, { body: { name: 'Cliente', notes: '', user_limit: '2', numbers_per_user: '2', storage_mb: '300' }, cookie: boss });
  assert.equal(db.prepare('SELECT storage_mb FROM accounts WHERE id = ?').get(acc).storage_mb, 300);
  fill(acc, 250);
  assert.match((await upload(cli)).location, /Imagen guardada/, 'con 300 MB entra');
  assert.match((await req('GET', '/clients', { cookie: boss })).text, /de 300 MB/);

  // Las sacadas de la biblioteca que ya no usa ninguna publicación no siguen ocupando.
  const orphan = fill(acc, 40, 0);
  await req('GET', '/library', { cookie: cli });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM uploads WHERE name = ?').get(orphan).n, 0);
  assert.equal(fs.existsSync(path.join(tmp, orphan)), false);
});
