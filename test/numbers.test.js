import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { syncConnections } from '../src/connections.js';

process.env.TZ = 'America/Argentina/Buenos_Aires';

// WhatsApp de mentira que recuerda qué números están pausados.
function fakeWa() {
  const paused = new Set();
  let jid = 0;
  return {
    paused,
    calls: [],
    status: (id) => ({ state: paused.has(id) ? 'paused' : 'open' }),
    isConnected: (id) => !paused.has(id),
    hasSession: () => true,
    isPaused: (id) => paused.has(id),
    pause(id) { paused.add(id); this.calls.push(['pause', id]); },
    async resume(id) { paused.delete(id); this.calls.push(['resume', id]); },
    startLink: async () => {},
    logout: async () => {},
    resolveChannel: async () => ({ jid: `${++jid}@newsletter`, name: `Canal ${jid}`, invite: 'X' }),
  };
}

test('números por usuario y pausa de cuentas vencidas', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-num-'));
  const db = openDb(':memory:');
  const wa = fakeWa();
  const server = createApp({ db, wa, config: { uploadsDir: tmp, timezone: process.env.TZ, secureCookies: false, setupToken: 'tok' } }).listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (method, url, { body, cookie } = {}) => {
    const res = await fetch(base + url, {
      method, redirect: 'manual',
      headers: { ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(cookie ? { cookie } : {}) },
      body: body ? new URLSearchParams(body) : undefined,
    });
    return { res, text: await res.text(), cookie: res.headers.get('set-cookie')?.split(';')[0], location: decodeURIComponent(res.headers.get('location') || '') };
  };
  const login = async (u) => (await req('POST', '/login', { body: { username: u, password: 'secreto123' } })).cookie;
  const numberOf = (label) => db.prepare('SELECT * FROM numbers WHERE label = ?').get(label);

  const boss = (await req('POST', '/setup', { body: { username: 'jefe', password: 'secreto123', setup_token: 'tok' } })).cookie;
  await req('POST', '/clients', { body: { name: 'Cliente', username: 'admin1', password: 'secreto123', expires_at: '2030-01-01', numbers_per_user: '2' }, cookie: boss });
  const acc = db.prepare("SELECT * FROM accounts WHERE name = 'Cliente'").get();
  assert.equal(acc.numbers_per_user, 2);
  const admin = await login('admin1');
  for (const u of ['lucia', 'mario']) await req('POST', '/users', { body: { username: u, password: 'secreto123', role: 'editor' }, cookie: admin });
  const lucia = await login('lucia');
  const mario = await login('mario');

  // Lucía vincula hasta 2 números a su nombre; el tercero se rechaza.
  await req('POST', '/numbers', { body: { label: 'L1' }, cookie: lucia });
  await req('POST', '/numbers', { body: { label: 'L2' }, cookie: lucia });
  const third = await req('POST', '/numbers', { body: { label: 'L3' }, cookie: lucia });
  assert.match(third.location, /hasta 2 números/);
  assert.equal(numberOf('L3'), undefined);
  const luciaId = db.prepare("SELECT id FROM users WHERE username = 'lucia'").get().id;
  assert.equal(numberOf('L1').owner_id, luciaId);
  await req('POST', `/numbers/${numberOf('L1').id}/channels`, { body: { link: 'https://whatsapp.com/channel/A' }, cookie: lucia });
  const chL1 = db.prepare('SELECT id FROM channels WHERE number_id = ?').get(numberOf('L1').id).id;

  // Mario no ve ni toca los números de Lucía, ni publica en sus canales.
  assert.doesNotMatch((await req('GET', '/numbers', { cookie: mario })).text, /<h2>L1<\/h2>/);
  assert.match((await req('GET', '/numbers', { cookie: lucia })).text, /<h2>L1<\/h2>/);
  assert.equal((await req('GET', `/numbers/${numberOf('L1').id}/status`, { cookie: mario })).res.status, 404);
  await req('POST', `/numbers/${numberOf('L1').id}/delete`, { cookie: mario });
  assert.ok(numberOf('L1'));
  await req('POST', `/channels/${chL1}/delete`, { cookie: mario });
  assert.ok(db.prepare('SELECT 1 FROM channels WHERE id = ?').get(chL1));
  const denied = await req('POST', '/posts', { body: { channel_id: String(chL1), type: 'text', text: 'X', scheduled_at: '2030-01-01T10:00' }, cookie: mario });
  assert.equal(denied.res.status, 400);
  assert.equal((await req('POST', `/numbers/${numberOf('L1').id}/owner`, { body: { owner: 'account' }, cookie: mario })).res.status, 403);

  // El admin ve todos, con su dueño, y puede pasar uno a toda la cuenta.
  const adminView = (await req('GET', '/numbers', { cookie: admin })).text;
  assert.match(adminView, /<h2>L1<\/h2>/);
  assert.match(adminView, /De lucia/);
  await req('POST', `/numbers/${numberOf('L1').id}/owner`, { body: { owner: 'account' }, cookie: admin });
  assert.equal(numberOf('L1').owner_id, null);
  const ok = await req('POST', '/posts', { body: { channel_id: String(chL1), type: 'text', text: 'Ahora sí', scheduled_at: '2030-01-01T10:00' }, cookie: mario });
  assert.equal(ok.res.status, 302, 'un número de toda la cuenta lo usa todo el equipo');
  // Devolvérselo a Lucía funciona (tiene 1); a alguien con 2 no.
  await req('POST', '/numbers', { body: { label: 'L3' }, cookie: lucia });
  const full = await req('POST', `/numbers/${numberOf('L1').id}/owner`, { body: { owner: String(luciaId) }, cookie: admin });
  assert.match(full.location, /ya tiene 2/);

  // Bloquear la cuenta pausa sus números (sin desvincularlos); renovarla los reconecta.
  db.prepare("INSERT INTO numbers (label, account_id, created_at) VALUES ('Del jefe', 1, 0)").run();
  await req('POST', `/clients/${acc.id}/expiry`, { body: { action: 'block' }, cookie: boss });
  const clientNumbers = db.prepare('SELECT id FROM numbers WHERE account_id = ?').all(acc.id).map((n) => n.id);
  for (const id of clientNumbers) assert.ok(wa.isPaused(id), `número ${id} en pausa`);
  assert.equal(wa.isPaused(numberOf('Del jefe').id), false, 'los del jefe siguen');
  await req('POST', `/clients/${acc.id}/expiry`, { body: { add_days: '30' }, cookie: boss });
  for (const id of clientNumbers) assert.equal(wa.isPaused(id), false, `número ${id} reconectado`);

  // El barrido de cada minuto hace lo mismo cuando la fecha pasa sola.
  db.prepare('UPDATE accounts SET expires_at = ? WHERE id = ?').run(Date.now() + 60000, acc.id);
  await syncConnections(db, wa, Date.now() + 120000);
  for (const id of clientNumbers) assert.ok(wa.isPaused(id));
  await syncConnections(db, wa, Date.now());
  for (const id of clientNumbers) assert.equal(wa.isPaused(id), false);
});
