import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { WhatsAppManager, formatPairCode, normalizePhone } from '../src/whatsapp.js';

process.env.TZ = 'America/Argentina/Buenos_Aires';

test('normaliza el número y da formato al código', () => {
  assert.equal(normalizePhone('+54 9 11 2345-6789'), '5491123456789');
  assert.equal(normalizePhone('0054 9 351 555 1234'), '5493515551234');
  assert.equal(normalizePhone('1234'), null, 'muy corto');
  assert.equal(normalizePhone('hola'), null);
  assert.equal(formatPairCode('k7qm2xrb'), 'K7QM-2XRB');
});

test('pedir el código: ok y falla', async () => {
  const wa = new WhatsAppManager({ sessionsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-pair-')) });
  const sock = { requestPairingCode: async (phone) => (phone === '5491123456789' ? 'abcd1234' : Promise.reject(new Error('bad'))), end() {} };
  const ok = { sock, pairPhone: '5491123456789', state: 'connecting' };
  wa.entries.set(1, ok);
  await wa.requestCode(ok, sock);
  assert.deepEqual(wa.status(1), { state: 'code', qr: null, code: 'ABCD-1234', pairPhone: '5491123456789', error: undefined });

  const bad = { sock, pairPhone: '111111111', state: 'connecting' };
  wa.entries.set(2, bad);
  await wa.requestCode(bad, sock);
  assert.equal(wa.status(2).state, 'unlinked');
  assert.match(wa.status(2).error, /no dio el código/);
  assert.equal(bad.sock, null, 'no queda una conexión colgada');

  await assert.rejects(wa.startPairing(3, '12'), /número completo/);
});

test('borra la sesión a medio vincular pero no la ya vinculada', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-pair-'));
  const wa = new WhatsAppManager({ sessionsDir: dir });
  // 1: pidió código y no lo puso (tiene "me" pero no "account").
  // 2: vinculada por QR (WhatsApp deja registered en false igual).
  const sessions = { 1: { registered: false, me: { id: '549@s.whatsapp.net' } }, 2: { registered: false, me: { id: 'x' }, account: { details: 'x' } } };
  for (const [id, creds] of Object.entries(sessions)) {
    fs.mkdirSync(wa.dirFor(id));
    fs.writeFileSync(path.join(wa.dirFor(id), 'creds.json'), JSON.stringify(creds));
  }
  wa.dropUnfinished(1);
  wa.dropUnfinished(2);
  assert.equal(wa.hasSession(1), false);
  assert.equal(wa.hasSession(2), true, 'nunca se borra una sesión ya vinculada');
});

test('pantalla de vincular con código', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-pair-'));
  const db = openDb(':memory:');
  const pairing = new Map();
  const calls = [];
  const wa = {
    status: (id) => (pairing.has(id) ? { state: 'code', code: 'ABCD-1234', pairPhone: pairing.get(id) } : { state: 'unlinked' }),
    isConnected: () => false,
    hasSession: () => false,
    isPaused: () => false,
    pause() {},
    async resume() {},
    startLink: async (id) => calls.push(['qr', id]),
    async startPairing(id, raw) {
      const phone = normalizePhone(raw);
      if (!phone) throw new Error('Escribí el número completo.');
      calls.push(['code', id, phone]);
      pairing.set(id, phone);
      return phone;
    },
    logout: async () => {},
  };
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
  const boss = (await req('POST', '/setup', { body: { username: 'jefe', password: 'secreto123', setup_token: 'tok' } })).cookie;
  await req('POST', '/users', { body: { username: 'ana', password: 'secreto123', role: 'editor' }, cookie: boss });
  const ana = (await req('POST', '/login', { body: { username: 'ana', password: 'secreto123' } })).cookie;
  await req('POST', '/numbers', { body: { label: 'Celu ventas', owner: 'me' }, cookie: boss });
  const id = db.prepare("SELECT id FROM numbers WHERE label = 'Celu ventas'").get().id;

  // La pestaña "Con código" muestra el formulario y no arranca el QR.
  calls.length = 0;
  const form = await req('GET', `/numbers/${id}/link?mode=code`, { cookie: boss });
  assert.match(form.text, /Pedir código/);
  assert.deepEqual(calls, []);

  const wrong = await req('POST', `/numbers/${id}/pair`, { body: { phone: '12' }, cookie: boss });
  assert.match(wrong.location, /mode=code&err=Escribí el número completo/);

  const ok = await req('POST', `/numbers/${id}/pair`, { body: { phone: '+54 9 11 2345-6789' }, cookie: boss });
  assert.equal(ok.location, `/numbers/${id}/link?mode=code`);
  assert.deepEqual(calls, [['code', id, '5491123456789']]);
  const shown = await req('GET', ok.location, { cookie: boss });
  assert.match(shown.text, /Tu código/);
  assert.match(shown.text, /para \+5491123456789/);
  assert.match((await req('GET', `/numbers/${id}/link?mode=code&new=1`, { cookie: boss })).text, /Pedir código/, 'cambiar el número vuelve al formulario');
  assert.equal((await req('GET', `/numbers/${id}/status`, { cookie: boss })).text.includes('ABCD-1234'), true);

  // La pestaña QR sigue funcionando como antes.
  await req('GET', `/numbers/${id}/link`, { cookie: boss });
  assert.deepEqual(calls.at(-1), ['qr', id]);

  // Otro usuario no puede pedir código para un número que no ve.
  assert.equal((await req('POST', `/numbers/${id}/pair`, { body: { phone: '5491123456789' }, cookie: ana })).res.status, 404);
});
