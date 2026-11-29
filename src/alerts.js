/**
 * Avisos de publicaciones que fallaron, "hacia arriba":
 *
 * - Si falla la publicación de alguien de contenidos, se avisa a los
 *   administradores de su cuenta.
 * - Si falla la de un administrador de un cliente, se avisa al superadmin que
 *   le vendió la cuenta.
 * - Si falla la de un superadmin, se le avisa a él mismo.
 *
 * El aviso queda en el panel (tabla `alerts`): Thiago eligió que no salga por
 * fuera. `externalSend` queda como punto de extensión por si más adelante se
 * quiere mandar por mail o WhatsApp (usa `users.alert_contact`).
 */

export function alertRecipients(db, post) {
  const author = post.created_by
    ? db.prepare('SELECT id, role, superadmin, account_id FROM users WHERE id = ?').get(post.created_by)
    : null;
  const accountId = author?.account_id ?? db.prepare(
    'SELECT n.account_id FROM posts p JOIN channels c ON c.id = p.channel_id JOIN numbers n ON n.id = c.number_id WHERE p.id = ?'
  ).get(post.id)?.account_id;
  const superadmins = () => db.prepare('SELECT id FROM users WHERE superadmin = 1').all();

  if (author?.superadmin) return [{ id: author.id }];
  if (author && author.role === 'admin') return superadmins();
  const admins = db.prepare("SELECT id FROM users WHERE account_id = ? AND role = 'admin'").all(accountId);
  // Sin administradores en la cuenta (o autor borrado): sube al superadmin.
  return admins.length ? admins : superadmins();
}

export function alertText(db, post, reason) {
  const info = db
    .prepare(
      `SELECT c.name AS channel, u.username AS author, a.name AS account FROM posts p
       JOIN channels c ON c.id = p.channel_id JOIN numbers n ON n.id = c.number_id
       LEFT JOIN accounts a ON a.id = n.account_id LEFT JOIN users u ON u.id = p.created_by WHERE p.id = ?`
    )
    .get(post.id) || {};
  const who = info.author ? ` de ${info.author}` : '';
  const where = info.account ? ` (${info.account})` : '';
  return `Falló una publicación${who} en el canal "${info.channel || '?'}"${where}: ${reason}`;
}

/** Crea los avisos de una publicación fallida y los manda por fuera si hay un canal configurado. */
export async function notifyFailure(db, postId, reason, { externalSend = null, now = Date.now() } = {}) {
  const post = db.prepare('SELECT id, created_by FROM posts WHERE id = ?').get(postId);
  if (!post) return [];
  const text = alertText(db, post, reason);
  const recipients = alertRecipients(db, post);
  const insert = db.prepare('INSERT INTO alerts (user_id, post_id, message, created_at, external_status) VALUES (?, ?, ?, ?, ?)');
  const ids = recipients.map((r) => insert.run(r.id, post.id, text, now, externalSend ? 'pending' : 'off').lastInsertRowid);
  if (externalSend) {
    for (const [i, r] of recipients.entries()) {
      const contact = db.prepare('SELECT alert_contact FROM users WHERE id = ?').get(r.id)?.alert_contact;
      let status = 'no_contact';
      if (contact) {
        try {
          await externalSend({ to: contact, text });
          status = 'sent';
        } catch (err) {
          status = 'error';
          console.error('aviso externo', err.message);
        }
      }
      db.prepare('UPDATE alerts SET external_status = ? WHERE id = ?').run(status, ids[i]);
    }
  }
  return ids;
}
