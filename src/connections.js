import { isExpired } from './db.js';

/**
 * Pone en pausa los números de las cuentas vencidas (sin desvincularlos) y
 * reanuda los de las cuentas que se renovaron. Así un cliente que no pagó no
 * queda conectado a WhatsApp, y al renovar vuelve solo, sin escanear el QR.
 */
export async function syncConnections(db, wa, now = Date.now()) {
  const rows = db
    .prepare('SELECT n.id, a.expires_at FROM numbers n LEFT JOIN accounts a ON a.id = n.account_id')
    .all();
  for (const n of rows) {
    const expired = isExpired(n, now);
    if (expired && !wa.isPaused(n.id) && (wa.hasSession(n.id) || wa.status(n.id).state !== 'unlinked')) wa.pause(n.id);
    else if (!expired && wa.isPaused(n.id)) await wa.resume(n.id).catch((err) => console.error('resume', n.id, err));
  }
}
