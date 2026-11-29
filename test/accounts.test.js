import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { Scheduler } from '../src/scheduler.js';

process.env.TZ = 'America/Argentina/Buenos_Aires';

test('migración: una base vieja con datos pasa entera a la Cuenta principal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-mig-'));
  const file = path.join(dir, 'app.db');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'editor')), created_at INTEGER NOT NULL, totp_secret TEXT);
    CREATE TABLE numbers (id INTEGER PRIMARY KEY, label TEXT NOT NULL, phone TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE channels (id INTEGER PRIMARY KEY, number_id INTEGER NOT NULL REFERENCES numbers(id) ON DELETE CASCADE, jid TEXT NOT NULL,
      name TEXT NOT NULL, invite TEXT, created_at INTEGER NOT NULL, UNIQUE (number_id, jid));
    CREATE TABLE posts (id INTEGER PRIMARY KEY, channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      type TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', image_path TEXT, poll_options TEXT, poll_multi INTEGER NOT NULL DEFAULT 0,
      scheduled_at INTEGER NOT NULL, status TEXT NOT NULL, error TEXT, sent_at INTEGER, created_by INTEGER, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, poll_correct INTEGER, image_caption TEXT);
    INSERT INTO users VALUES (1, 'jefe', 'jefe', 'x', 'admin', 0, NULL), (2, 'ana', 'ana', 'x', 'editor', 0, NULL), (3, 'otro', 'otro', 'x', 'admin', 0, NULL);
    INSERT INTO numbers VALUES (1, 'Número 1', '549', 0);
    INSERT INTO channels VALUES (1, 1, '1@newsletter', 'Canal', NULL, 0);
    INSERT INTO posts (channel_id, type, text, image_path, scheduled_at, status, created_by, created_at, updated_at)
      VALUES (1, 'image', '', '1-aaaaaaaaaaaa.jpg', 5, 'scheduled', 2, 0, 0);
  `);
  old.close();

  const db = openDb(file);
  const acc = db.prepare('SELECT * FROM accounts').all();
  assert.equal(acc.length, 1);
  assert.equal(acc[0].name, 'Cuenta principal');
  assert.equal(acc[0].expires_at, null, 'la cuenta de siempre no vence');
  assert.deepEqual(db.prepare('SELECT username, account_id, superadmin FROM users ORDER BY id').all().map((u) => ({ ...u })), [
    { username: 'jefe', account_id: acc[0].id, superadmin: 1 },
    { username: 'ana', account_id: acc[0].id, superadmin: 0 },
    { username: 'otro', account_id: acc[0].id, superadmin: 0 },
  ]);
  assert.equal(db.prepare('SELECT account_id FROM numbers').get().account_id, acc[0].id);
  assert.equal(db.prepare('SELECT account_id FROM uploads').get().account_id, acc[0].id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM posts').get().n, 1, 'no se pierden publicaciones');
  db.close();
  // Abrir de nuevo no duplica nada.
  const again = openDb(file);
  assert.equal(again.prepare('SELECT COUNT(*) AS n FROM accounts').get().n, 1);
  assert.equal(again.prepare('SELECT COUNT(*) AS n FROM users WHERE superadmin = 1').get().n, 1);
});

test('clientes con vencimiento y datos separados', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-acc-'));
  const db = openDb(':memory:');
  let jid = 0;
  const wa = {
    status: () => ({ state: 'open' }),
    isConnected: () => true,
    startLink: async () => {},
    logout: async () => {},
    resolveChannel: async () => ({ jid: `${++jid}@newsletter`, name: `Canal ${jid}`, invite: 'X' }),
  };
  const config = { uploadsDir: tmp, timezone: 'America/Argentina/Buenos_Aires', secureCookies: false, setupToken: 'tok' };
  const server = createApp({ db, wa, config }).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, url, { body, cookie } = {}) => {
    const res = await fetch(base + url, {
      method,
      redirect: 'manual',
      headers: { ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(cookie ? { cookie } : {}) },
      body: body ? new URLSearchParams(body) : undefined,
    });
    return { res, text: await res.text(), cookie: res.headers.get('set-cookie')?.split(';')[0], location: decodeURIComponent(res.headers.get('location') || '') };
  };
  const login = async (username) => (await req('POST', '/login', { body: { username, password: 'secreto123' } }));

  const boss = (await req('POST', '/setup', { body: { username: 'jefe', password: 'secreto123', setup_token: 'tok' } })).cookie;
  await req('POST', '/numbers', { body: { label: 'Número del jefe' }, cookie: boss });
  await req('POST', '/numbers/1/channels', { body: { link: 'https://whatsapp.com/channel/A' }, cookie: boss });
  await req('POST', '/posts', { body: { channel_id: '1', type: 'text', text: 'Post del jefe', scheduled_at: '2030-01-01T10:00' }, cookie: boss });

  // El superadmin crea un cliente con su administrador.
  const created = await req('POST', '/clients', {
    body: { name: 'Agencia Pérez', username: 'perez', password: 'secreto123', expires_at: '2030-06-30' }, cookie: boss,
  });
  assert.match(created.location, /Agencia Pérez/);
  const client = db.prepare("SELECT * FROM accounts WHERE name = 'Agencia Pérez'").get();
  assert.equal(new Date(client.expires_at).toISOString(), '2030-07-01T02:59:59.999Z', 'vale hasta el final del día, hora argentina');

  const perez = (await login('perez')).cookie;
  assert.ok(perez);
  // Solo el superadmin ve la página de clientes.
  assert.equal((await req('GET', '/clients', { cookie: perez })).res.status, 403);
  assert.match((await req('GET', '/clients', { cookie: boss })).text, /Agencia Pérez/);

  // El cliente no ve nada del jefe.
  assert.doesNotMatch((await req('GET', '/posts', { cookie: perez })).text, /Post del jefe/);
  assert.doesNotMatch((await req('GET', '/numbers', { cookie: perez })).text, /Número del jefe/);
  assert.doesNotMatch((await req('GET', '/users', { cookie: perez })).text, /jefe/);
  assert.equal((await req('GET', '/numbers/1/status', { cookie: perez })).res.status, 404);
  await req('POST', '/channels/1/delete', { cookie: perez });
  assert.ok(db.prepare('SELECT 1 FROM channels WHERE id = 1').get(), 'no puede borrar canales ajenos');
  const foreign = await req('POST', '/posts', { body: { channel_id: '1', type: 'text', text: 'Intruso', scheduled_at: '2030-01-01T10:00' }, cookie: perez });
  assert.equal(foreign.res.status, 400, 'no puede publicar en un canal ajeno');
  const bossPost = db.prepare("SELECT id FROM posts WHERE text = 'Post del jefe'").get().id;
  assert.equal((await req('GET', `/posts/${bossPost}/edit`, { cookie: perez })).res.status, 404);
  const bossId = db.prepare("SELECT id FROM users WHERE username = 'jefe'").get().id;
  await req('POST', `/users/${bossId}/delete`, { cookie: perez });
  assert.ok(db.prepare('SELECT 1 FROM users WHERE id = ?').get(bossId), 'no puede borrar usuarios ajenos');

  // Imágenes: cada cuenta ve solo las suyas.
  fs.writeFileSync(path.join(tmp, '1-bbbbbbbbbbbb.jpg'), 'x');
  db.prepare('INSERT INTO uploads (name, account_id, created_at) VALUES (?, 1, 0)').run('1-bbbbbbbbbbbb.jpg');
  assert.equal((await req('GET', '/uploads/1-bbbbbbbbbbbb.jpg', { cookie: perez })).res.status, 404);
  assert.equal((await req('GET', '/uploads/1-bbbbbbbbbbbb.jpg', { cookie: boss })).res.status, 200);

  // El cliente arma lo suyo: número, canal, subcuenta y publicación.
  await req('POST', '/numbers', { body: { label: 'Número Pérez' }, cookie: perez });
  const perezNumber = db.prepare("SELECT id FROM numbers WHERE label = 'Número Pérez'").get().id;
  await req('POST', `/numbers/${perezNumber}/channels`, { body: { link: 'https://whatsapp.com/channel/B' }, cookie: perez });
  const perezChannel = db.prepare('SELECT id FROM channels WHERE number_id = ?').get(perezNumber).id;
  await req('POST', '/users', { body: { username: 'lucia', password: 'secreto123', role: 'editor' }, cookie: perez });
  assert.equal(db.prepare("SELECT account_id FROM users WHERE username = 'lucia'").get().account_id, client.id, 'la subcuenta queda en el cliente');
  const lucia = (await login('lucia')).cookie;

  // Plan: admin + 2 usuarios. El tercero se rechaza hasta que el superadmin sume uno extra.
  assert.equal(client.user_limit, 2, 'por defecto incluye 2 usuarios');
  assert.match((await req('GET', '/users', { cookie: perez })).text, /Usás <strong>1<\/strong>/);
  await req('POST', '/users', { body: { username: 'mario', password: 'secreto123', role: 'editor' }, cookie: perez });
  const full = await req('POST', '/users', { body: { username: 'tercero', password: 'secreto123', role: 'admin' }, cookie: perez });
  assert.match(full.location, /pedí un usuario extra/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE username = 'tercero'").get().n, 0);
  assert.doesNotMatch((await req('GET', '/users', { cookie: perez })).text, /Agregar a contenidos/, 'sin lugar no se ofrece crear');
  assert.equal((await req('POST', `/clients/${client.id}/users`, { body: { step: '1' }, cookie: perez })).res.status, 403, 'el cliente no se sube el límite');
  await req('POST', `/clients/${client.id}/users`, { body: { step: '1' }, cookie: boss });
  assert.equal(db.prepare('SELECT user_limit FROM accounts WHERE id = ?').get(client.id).user_limit, 3);
  await req('POST', '/users', { body: { username: 'tercero', password: 'secreto123', role: 'editor' }, cookie: perez });
  assert.equal(db.prepare("SELECT account_id FROM users WHERE username = 'tercero'").get().account_id, client.id);
  // Bajar el límite no borra a nadie.
  await req('POST', `/clients/${client.id}/users`, { body: { user_limit: '1' }, cookie: boss });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE account_id = ?').get(client.id).n, 4);
  assert.match((await req('GET', '/clients', { cookie: boss })).text, /3 de 1/);
  // Mi plan: el admin del cliente ve su plan, el total y tu contacto; contenidos no.
  await req('POST', '/clients/contact', { body: { contact: 'WhatsApp +54 9 11 5555-0000' }, cookie: boss });
  await req('POST', `/clients/${client.id}/rename`, {
    body: { name: 'Agencia Pérez', notes: '', plan_name: 'Mensual', plan_price: '25', plan_users: '2', extra_user_price: '10' }, cookie: boss,
  });
  const plan = (await req('GET', '/plan', { cookie: perez })).text;
  assert.match(plan, /US\$25 por mes/);
  assert.match(plan, /Total por mes<\/th><td><strong>US\$25/, 'límite 1 < 2 incluidos: sin extras');
  assert.match(plan, /5555-0000/);
  assert.doesNotMatch(plan, /Cuenta principal|jefe/, 'no ve nada de otras cuentas');
  assert.equal((await req('GET', '/plan', { cookie: lucia })).res.status, 403);
  await req('POST', `/clients/${client.id}/users`, { body: { user_limit: '4' }, cookie: boss });
  assert.match((await req('GET', '/plan', { cookie: perez })).text, /Total por mes<\/th><td><strong>US\$45/, '25 + 2 extras × 10');
  assert.match((await req('GET', '/clients', { cookie: boss })).text, /US\$45\/mes/);

  // Planes modelo y facturación del mes.
  await req('POST', '/plans', { body: { plan_name: 'Pro', plan_price: '200', users: '5', extra_user_price: '15' }, cookie: boss });
  assert.equal((await req('POST', '/plans', { body: { plan_name: 'X', users: '1' }, cookie: perez })).res.status, 403);
  const pro = db.prepare("SELECT * FROM plans WHERE name = 'Pro'").get();
  assert.equal(pro.price, 200);
  await req('POST', '/plans', { body: { id: String(pro.id), plan_name: 'Pro', plan_price: '250', users: '5', extra_user_price: '15' }, cookie: boss });
  assert.equal(db.prepare('SELECT price FROM plans WHERE id = ?').get(pro.id).price, 250);
  const summary = (await req('GET', '/clients', { cookie: boss })).text;
  assert.match(summary, /Facturación mensual<\/span><strong>US\$45</);
  assert.match(summary, /data-price="250"/);

  // La cuenta principal no tiene límite.
  await req('POST', '/users', { body: { username: 'ana1', password: 'secreto123', role: 'editor' }, cookie: boss });
  await req('POST', '/users', { body: { username: 'ana2', password: 'secreto123', role: 'editor' }, cookie: boss });
  await req('POST', '/users', { body: { username: 'ana3', password: 'secreto123', role: 'editor' }, cookie: boss });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE username LIKE 'ana_'").get().n, 3);
  await req('POST', '/posts', { body: { channel_id: String(perezChannel), type: 'text', text: 'Post de Lucía', scheduled_at: '2030-01-01T10:00' }, cookie: lucia });
  assert.match((await req('GET', '/posts', { cookie: perez })).text, /Post de Lucía/);
  assert.doesNotMatch((await req('GET', '/posts', { cookie: boss })).text, /Post de Lucía/, 'el superadmin tampoco mezcla los datos del cliente con los suyos');

  // Aviso cuando faltan pocos días.
  db.prepare('UPDATE accounts SET expires_at = ? WHERE id = ?').run(Date.now() + 3 * 86400000, client.id);
  assert.match((await req('GET', '/posts', { cookie: perez })).text, /La cuenta vence en (2|3) días/);

  // Bloqueo: se cierran las sesiones del admin y de la subcuenta, y nadie puede entrar.
  await req('POST', `/clients/${client.id}/expiry`, { body: { action: 'block' }, cookie: boss });
  assert.equal((await req('GET', '/posts', { cookie: perez })).location, '/login?expired=1');
  assert.equal((await req('GET', '/posts', { cookie: lucia })).location, '/login?expired=1');
  const denied = await login('lucia');
  assert.equal(denied.res.status, 403);
  assert.equal(denied.cookie, undefined);
  assert.match(denied.text, /cuenta está vencida/);
  // El superadmin sigue entrando y no se puede bloquear a sí mismo.
  assert.equal((await req('GET', '/posts', { cookie: boss })).res.status, 200);
  await req('POST', `/clients/1/expiry`, { body: { action: 'block' }, cookie: boss });
  assert.equal(db.prepare('SELECT expires_at FROM accounts WHERE id = 1').get().expires_at, null);

  // Con la cuenta vencida, lo programado del cliente no sale; lo del jefe sí.
  const sent = [];
  db.prepare('UPDATE posts SET scheduled_at = 0').run();
  const scheduler = new Scheduler({ db, wa: { isConnected: () => true, publish: async (n, j, step) => sent.push(step.text) }, uploadsDir: tmp, gapMs: 0 });
  await scheduler.tick();
  assert.deepEqual(sent, ['Post del jefe']);
  const blocked = db.prepare("SELECT status, error FROM posts WHERE text = 'Post de Lucía'").get();
  assert.equal(blocked.status, 'failed');
  assert.match(blocked.error, /vencida/);

  // Al extender la fecha vuelven a entrar.
  await req('POST', `/clients/${client.id}/expiry`, { body: { add_days: '30' }, cookie: boss });
  const renewed = db.prepare('SELECT expires_at FROM accounts WHERE id = ?').get(client.id).expires_at;
  assert.ok(renewed > Date.now() + 29 * 86400000 && renewed < Date.now() + 32 * 86400000);
  assert.ok((await login('lucia')).cookie);

  // Borrar un cliente exige escribir su nombre y se lleva todo lo suyo.
  await req('POST', `/clients/${client.id}/delete`, { body: { confirm: 'otro' }, cookie: boss });
  assert.ok(db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(client.id));
  await req('POST', `/clients/${client.id}/delete`, { body: { confirm: 'Agencia Pérez' }, cookie: boss });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE account_id = ?').get(client.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM numbers WHERE id = ?').get(perezNumber).n, 0);
  assert.ok(db.prepare("SELECT 1 FROM posts WHERE text = 'Post del jefe'").get());
});
