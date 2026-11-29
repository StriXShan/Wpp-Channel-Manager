import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';

process.env.TZ = 'America/Argentina/Buenos_Aires';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-lib-'));
const db = openDb(':memory:');
const wa = { status: () => ({ state: 'open' }), isConnected: () => true, startLink: async () => {}, logout: async () => {},
  resolveChannel: async () => ({ jid: '1@newsletter', name: 'Canal', invite: 'ABC' }) };
const config = { uploadsDir: tmp, timezone: 'America/Argentina/Buenos_Aires', secureCookies: false, setupToken: 'codigo' };
const server = createApp({ db, wa, config }).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());

async function req(method, url, { body, form, cookie } = {}) {
  const res = await fetch(base + url, {
    method,
    redirect: 'manual',
    headers: { ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(cookie ? { cookie } : {}) },
    body: form || (body ? new URLSearchParams(body) : undefined),
  });
  return { res, text: await res.text(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

const png = (color) => sharp({ create: { width: 20, height: 20, channels: 3, background: color } }).png().toBuffer();

test('biblioteca: subir, reusar en una publicación, permisos y borrar', async () => {
  const admin = (await req('POST', '/setup', { body: { username: 'jefe', password: 'secreto123', setup_token: 'codigo' } })).cookie;
  await req('POST', '/numbers', { body: { label: 'N1' }, cookie: admin });
  await req('POST', '/numbers/1/channels', { body: { link: 'https://whatsapp.com/channel/ABC' }, cookie: admin });
  await req('POST', '/users', { body: { username: 'ana', password: 'secreto123', role: 'editor' }, cookie: admin });
  const ana = (await req('POST', '/login', { body: { username: 'ana', password: 'secreto123' } })).cookie;

  const form = new FormData();
  form.append('images', new Blob([await png('red')], { type: 'image/png' }), 'promo-roja.png');
  form.append('images', new Blob([await png('blue')], { type: 'image/png' }), 'fondo azul.png');
  const up = await req('POST', '/library', { form, cookie: ana });
  assert.match(decodeURIComponent(up.res.headers.get('location')), /2 imágenes guardadas/);
  const imgs = db.prepare('SELECT * FROM uploads ORDER BY title').all();
  assert.deepEqual(imgs.map((i) => i.title), ['fondo azul', 'promo-roja']);

  // El resto del equipo ve la biblioteca y busca por nombre.
  const page = await req('GET', '/library?q=promo', { cookie: admin });
  assert.match(page.text, /promo-roja/);
  assert.doesNotMatch(page.text, /fondo azul/);

  // Usar una imagen de la biblioteca en una publicación.
  const [blue, red] = imgs;
  const pre = await req('GET', `/posts/new?image=${red.name}`, { cookie: admin });
  assert.match(pre.text, new RegExp(`value="${red.name}" checked`));
  const ok = await req('POST', '/posts', { body: { channel_id: '1', type: 'image', library_image: red.name, scheduled_at: '2030-01-01T10:00' }, cookie: admin });
  assert.equal(ok.res.status, 302);
  assert.equal(db.prepare('SELECT image_path FROM posts').get().image_path, red.name);

  // Nombres inventados no se aceptan.
  const bad = await req('POST', '/posts', { body: { channel_id: '1', type: 'image', library_image: '../app.db', scheduled_at: '2030-01-01T10:00' }, cookie: admin });
  assert.equal(bad.res.status, 400);

  // Otra persona de contenidos no puede borrar ni renombrar lo que subió Ana; un admin sí.
  await req('POST', '/users', { body: { username: 'beto', password: 'secreto123', role: 'editor' }, cookie: admin });
  const beto = (await req('POST', '/login', { body: { username: 'beto', password: 'secreto123' } })).cookie;
  await req('POST', `/library/${blue.name}/delete`, { cookie: beto });
  assert.ok(db.prepare('SELECT 1 FROM uploads WHERE name = ?').get(blue.name));

  // Borrar una imagen sin usar elimina el archivo; una usada queda para su publicación.
  await req('POST', `/library/${blue.name}/delete`, { cookie: admin });
  assert.equal(db.prepare('SELECT 1 FROM uploads WHERE name = ?').get(blue.name), undefined);
  assert.equal(fs.existsSync(path.join(tmp, blue.name)), false);
  await req('POST', `/library/${red.name}/delete`, { cookie: ana });
  assert.equal(db.prepare('SELECT in_library FROM uploads WHERE name = ?').get(red.name).in_library, 0);
  assert.ok(fs.existsSync(path.join(tmp, red.name)));
  assert.doesNotMatch((await req('GET', '/library', { cookie: ana })).text, /promo-roja/);
  assert.equal((await req('GET', `/uploads/${red.name}`, { cookie: ana })).res.status, 200, 'la publicación sigue mostrando su imagen');
});

test('guía de uso: cada rol ve sus temas', async () => {
  const admin = (await req('POST', '/login', { body: { username: 'jefe', password: 'secreto123' } })).cookie;
  const ana = (await req('POST', '/login', { body: { username: 'ana', password: 'secreto123' } })).cookie;
  const forAdmin = (await req('GET', '/help', { cookie: admin })).text;
  const forEditor = (await req('GET', '/help', { cookie: ana })).text;
  assert.match(forAdmin, /Vincular un número/);
  assert.match(forAdmin, /Clientes, planes y vencimientos/, 'el primer admin es superadmin');
  assert.match(forEditor, /Programar una publicación/);
  assert.doesNotMatch(forEditor, /Vincular un número|Clientes, planes/);
  assert.equal((await req('GET', '/help')).res.headers.get('location'), '/login');
});

test('avisos en el panel: se ven arriba, se listan y se marcan leídos', async () => {
  const admin = (await req('POST', '/login', { body: { username: 'jefe', password: 'secreto123' } })).cookie;
  const jefe = db.prepare("SELECT id FROM users WHERE username = 'jefe'").get().id;
  db.prepare("INSERT INTO alerts (user_id, message, created_at) VALUES (?, 'Falló una publicación de ana', ?)").run(jefe, Date.now());
  assert.match((await req('GET', '/posts', { cookie: admin })).text, /Tenés 1 aviso/);
  assert.match((await req('GET', '/alerts', { cookie: admin })).text, /Falló una publicación de ana/);
  await req('POST', '/alerts/read', { cookie: admin });
  assert.doesNotMatch((await req('GET', '/posts', { cookie: admin })).text, /Tenés 1 aviso/);
  const bad = await req('POST', '/account/alert-contact', { body: { alert_contact: 'cualquier cosa' }, cookie: admin });
  assert.match(decodeURIComponent(bad.res.headers.get('location')), /mail o un número/);
  await req('POST', '/account/alert-contact', { body: { alert_contact: 'jefe@mail.com' }, cookie: admin });
  assert.equal(db.prepare('SELECT alert_contact FROM users WHERE id = ?').get(jefe).alert_contact, 'jefe@mail.com');
});
