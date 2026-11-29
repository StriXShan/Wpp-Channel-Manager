import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { checkPassword } from '../src/auth.js';

process.env.TZ = 'America/Argentina/Buenos_Aires';
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('robo del superadmin: códigos de respaldo, sesiones, registro y recuperación por SSH', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-rec-'));
  const db = openDb(path.join(dataDir, 'app.db'));
  const wa = { status: () => ({ state: 'open' }), isConnected: () => true, startLink: async () => {}, logout: async () => {} };
  const server = createApp({ db, wa, config: { uploadsDir: path.join(dataDir, 'up'), timezone: process.env.TZ, secureCookies: false, setupToken: 'tok' } }).listen(0);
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
  const { TOTP, Secret } = await import('otpauth');

  const boss = (await req('POST', '/setup', { body: { username: 'jefe', password: 'secreto123', setup_token: 'tok' } })).cookie;
  assert.match((await req('GET', '/posts', { cookie: boss })).text, /no tenés la verificación en dos pasos/);

  // Activar dos pasos muestra 10 códigos de respaldo una sola vez.
  const page = (await req('GET', '/account', { cookie: boss })).text;
  const secret = page.match(/name="secret" value="([A-Z2-7]+)"/)[1];
  const totp = new TOTP({ secret: Secret.fromBase32(secret) });
  const enabled = await req('POST', '/account/2fa/enable', { body: { secret, code: totp.generate() }, cookie: boss });
  const codes = [...enabled.text.matchAll(/<li><code>([a-f0-9]{5}-[a-f0-9]{5})<\/code><\/li>/g)].map((m) => m[1]);
  assert.equal(codes.length, 10);
  assert.doesNotMatch((await req('GET', '/account', { cookie: boss })).text, new RegExp(codes[0]), 'no se vuelven a mostrar');

  // Entrar con un código de respaldo funciona una sola vez.
  const loginWith = async (code) => {
    const step1 = await req('POST', '/login', { body: { username: 'jefe', password: 'secreto123' } });
    const token = step1.text.match(/name="token" value="([a-f0-9]+)"/)[1];
    return req('POST', '/login/2fa', { body: { token, code } });
  };
  const viaBackup = await loginWith(codes[0].toUpperCase());
  assert.ok(viaBackup.cookie, 'entra con código de respaldo');
  assert.equal((await loginWith(codes[0])).res.status, 401, 'el mismo código no sirve dos veces');

  // Cerrar las otras sesiones deja afuera a la otra, no a la actual.
  await req('POST', '/account/sessions/close', { cookie: boss });
  assert.equal((await req('GET', '/posts', { cookie: viaBackup.cookie })).res.status, 302);
  assert.equal((await req('GET', '/posts', { cookie: boss })).res.status, 200);

  // Superadmin de respaldo: hace falta la contraseña propia.
  await req('POST', '/users', { body: { username: 'socio', password: 'secreto123', role: 'admin' }, cookie: boss });
  const socioId = db.prepare("SELECT id FROM users WHERE username = 'socio'").get().id;
  await req('POST', `/users/${socioId}/superadmin`, { body: { password: 'mala' }, cookie: boss });
  assert.equal(db.prepare('SELECT superadmin FROM users WHERE id = ?').get(socioId).superadmin, 0);
  await req('POST', `/users/${socioId}/superadmin`, { body: { password: 'secreto123' }, cookie: boss });
  assert.equal(db.prepare('SELECT superadmin FROM users WHERE id = ?').get(socioId).superadmin, 1);
  const socio = (await req('POST', '/login', { body: { username: 'socio', password: 'secreto123' } })).cookie;
  assert.equal((await req('GET', '/clients', { cookie: socio })).res.status, 200);
  // Un superadmin no puede borrar al otro desde el panel (un intruso tampoco).
  const bossId = db.prepare("SELECT id FROM users WHERE username = 'jefe'").get().id;
  await req('POST', `/users/${bossId}/delete`, { cookie: socio });
  assert.ok(db.prepare('SELECT 1 FROM users WHERE id = ?').get(bossId));

  // Registro de actividad.
  await req('POST', '/clients', { body: { name: 'Cliente A', username: 'cli', password: 'secreto123', expires_at: '2030-01-01' }, cookie: socio });
  const activity = (await req('GET', '/activity', { cookie: boss })).text;
  assert.match(activity, /Cliente &#34;Cliente A&#34; creado/);
  assert.match(activity, /login_fallido/);
  assert.equal((await req('GET', '/activity', { cookie: (await req('POST', '/login', { body: { username: 'cli', password: 'secreto123' } })).cookie })).res.status, 403);

  // Recuperación por SSH: contraseña nueva, sin dos pasos, sesiones cerradas, y --solo saca al otro superadmin.
  const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/recover.js', 'jefe', '--solo'], {
    cwd: root, env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8',
  });
  const newPass = out.match(/con esta contraseña: (\S+)/)[1];
  const after = db.prepare("SELECT password_hash, totp_secret, superadmin FROM users WHERE username = 'jefe'").get();
  assert.ok(checkPassword(newPass, after.password_hash));
  assert.equal(after.totp_secret, null);
  assert.equal(db.prepare('SELECT superadmin FROM users WHERE id = ?').get(socioId).superadmin, 0);
  assert.equal((await req('GET', '/clients', { cookie: socio })).res.status, 302, 'el intruso quedó afuera');
  assert.ok((await req('POST', '/login', { body: { username: 'jefe', password: newPass } })).cookie);
  assert.match(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/recover.js'], { cwd: root, env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8' }), /- jefe/);
});
