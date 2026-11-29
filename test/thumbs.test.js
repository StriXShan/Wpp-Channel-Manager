import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { backfillThumbs, thumbPath } from '../src/images.js';
import { storageUsed } from '../src/storage.js';

process.env.TZ = 'America/Argentina/Buenos_Aires';

test('miniaturas: se crean al subir, también para las viejas, no cuentan en el cupo y se borran con la imagen', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-thumb-'));
  const db = openDb(':memory:');
  const wa = { status: () => ({ state: 'open' }), isConnected: () => true, isPaused: () => false, startLink: async () => {}, logout: async () => {},
    resolveChannel: async () => ({ jid: '1@newsletter', name: 'Canal', invite: 'X' }) };
  const server = createApp({ db, wa, config: { uploadsDir: tmp, timezone: 'America/Argentina/Buenos_Aires', secureCookies: false, setupToken: 'tok' } }).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, url, { body, form, cookie } = {}) => {
    const res = await fetch(base + url, {
      method, redirect: 'manual',
      headers: { ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(cookie ? { cookie } : {}) },
      body: form || (body ? new URLSearchParams(body) : undefined),
    });
    return { res, buf: Buffer.from(await res.arrayBuffer()), cookie: res.headers.get('set-cookie')?.split(';')[0] };
  };
  const boss = (await req('POST', '/setup', { body: { username: 'jefe', password: 'secreto123', setup_token: 'tok' } })).cookie;
  await req('POST', '/clients', { body: { name: 'Otro', username: 'otro', password: 'secreto123' }, cookie: boss });
  const otro = (await req('POST', '/login', { body: { username: 'otro', password: 'secreto123' } })).cookie;

  // Una foto grande con ruido (no comprime casi nada), como una de celular.
  const big = await sharp(Buffer.from(Array.from({ length: 1600 * 1200 * 3 }, () => Math.floor(Math.random() * 256))), { raw: { width: 1600, height: 1200, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
  const form = new FormData();
  form.append('images', new Blob([big], { type: 'image/jpeg' }), 'foto.jpg');
  await req('POST', '/library', { form, cookie: boss });
  const { name } = db.prepare('SELECT name FROM uploads').get();
  const original = fs.readFileSync(path.join(tmp, name));
  const thumb = thumbPath(tmp, name);
  assert.ok(fs.existsSync(thumb), 'la miniatura se crea al subir');
  const meta = await sharp(fs.readFileSync(thumb)).metadata(); // desde buffer: en Windows un archivo abierto no se puede borrar
  assert.equal(meta.format, 'webp');
  assert.ok(meta.width <= 440 && meta.height <= 440, 'es chica');
  assert.ok(fs.statSync(thumb).size < original.length / 10, 'pesa mucho menos que la original');
  assert.equal((await sharp(fs.readFileSync(path.join(tmp, name))).metadata()).width, 1600, 'la original no se achica');

  // Se sirve a la misma cuenta y a nadie más.
  const got = await req('GET', `/thumbs/${name}`, { cookie: boss });
  assert.equal(got.res.status, 200);
  assert.match(got.res.headers.get('content-type'), /webp/);
  assert.equal((await req('GET', `/thumbs/${name}`, { cookie: otro })).res.status, 404);
  assert.equal((await req('GET', '/thumbs/..%2Fapp.db', { cookie: boss })).res.status, 404);

  // El cupo cuenta solo la original.
  assert.equal(storageUsed(db, tmp, 1), original.length);

  // Imágenes subidas antes: la miniatura se crea al pedirla, o en el repaso al arrancar.
  fs.rmSync(thumb);
  assert.equal((await req('GET', `/thumbs/${name}`, { cookie: boss })).res.status, 200);
  assert.ok(fs.existsSync(thumb));
  fs.rmSync(thumb);
  assert.equal(await backfillThumbs(db, tmp), 1);
  assert.ok(fs.existsSync(thumb));

  // Un archivo que no es una imagen de verdad no rompe: se manda tal cual y no se crea miniatura.
  fs.writeFileSync(path.join(tmp, '1-bbbbbbbbbbbb.jpg'), '<svg></svg>');
  db.prepare('INSERT INTO uploads (name, account_id, created_at, in_library) VALUES (?, 1, 0, 1)').run('1-bbbbbbbbbbbb.jpg');
  assert.equal((await req('GET', '/thumbs/1-bbbbbbbbbbbb.jpg', { cookie: boss })).res.status, 200);
  assert.ok(!fs.existsSync(thumbPath(tmp, '1-bbbbbbbbbbbb.jpg')));

  // Al borrar la imagen se va también la miniatura.
  await req('POST', `/library/${name}/delete`, { cookie: boss });
  assert.ok(!fs.existsSync(path.join(tmp, name)));
  assert.ok(!fs.existsSync(thumb));
});
