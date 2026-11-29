import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { notifyFailure } from '../src/alerts.js';

function setup() {
  const db = openDb(':memory:');
  const now = Date.now();
  db.prepare("INSERT INTO accounts (id, name, created_at) VALUES (1, 'Principal', ?), (2, 'Agencia', ?)").run(now, now);
  const user = (id, username, role, account, superadmin = 0) =>
    db.prepare('INSERT INTO users (id, username, name, password_hash, role, account_id, superadmin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, username, username, 'x', role, account, superadmin, now);
  user(1, 'jefe', 'admin', 1, 1);
  user(2, 'cliente', 'admin', 2);
  user(3, 'ana', 'editor', 2);
  db.prepare("INSERT INTO numbers (id, label, account_id, created_at) VALUES (1, 'N', 2, ?), (2, 'M', 1, ?)").run(now, now);
  db.prepare("INSERT INTO channels (id, number_id, jid, name, created_at) VALUES (1, 1, 'a@newsletter', 'Ofertas', ?), (2, 2, 'b@newsletter', 'Propio', ?)").run(now, now);
  const post = (by, channel = 1) =>
    db.prepare("INSERT INTO posts (channel_id, type, text, scheduled_at, status, created_by, created_at, updated_at) VALUES (?, 'text', 'hola', ?, 'failed', ?, ?, ?)")
      .run(channel, now, by, now, now).lastInsertRowid;
  const to = (postId) => db.prepare('SELECT user_id FROM alerts WHERE post_id = ? ORDER BY user_id').all(postId).map((r) => r.user_id);
  return { db, post, to };
}

test('la falla de contenidos le avisa al admin de su cuenta', async () => {
  const { db, post, to } = setup();
  const id = post(3);
  await notifyFailure(db, id, 'El número estaba desconectado.');
  assert.deepEqual(to(id), [2]);
  assert.match(db.prepare('SELECT message FROM alerts').get().message, /de ana en el canal "Ofertas" \(Agencia\): El número estaba desconectado/);
});

test('la falla del admin de un cliente le avisa al superadmin; la del superadmin, a él mismo', async () => {
  const { db, post, to } = setup();
  const a = post(2);
  await notifyFailure(db, a, 'x');
  assert.deepEqual(to(a), [1]);
  const b = post(1, 2);
  await notifyFailure(db, b, 'x');
  assert.deepEqual(to(b), [1]);
});

test('canal externo: manda al contacto guardado y registra el resultado', async () => {
  const { db, post } = setup();
  db.prepare("UPDATE users SET alert_contact = 'cliente@mail.com' WHERE id = 2").run();
  const sent = [];
  await notifyFailure(db, post(3), 'x', { externalSend: async (m) => sent.push(m) });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'cliente@mail.com');
  assert.equal(db.prepare('SELECT external_status FROM alerts').get().external_status, 'sent');
});
