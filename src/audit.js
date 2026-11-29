import crypto from 'node:crypto';

// Registro de actividad: entradas al panel y cambios sensibles (clientes,
// planes, superadmins, contraseñas, dos pasos). Sirve para ver qué pasó si
// alguien entra con un usuario robado.
export function audit(db, { user = null, ip = null, action, detail = '' }) {
  db.prepare('INSERT INTO audit (at, user_id, username, ip, action, detail) VALUES (?, ?, ?, ?, ?, ?)').run(
    Date.now(), user?.id ?? null, user?.username ?? null, ip, action, String(detail).slice(0, 500)
  );
}

// Códigos de respaldo para entrar si se pierde el celular de la app de dos
// pasos. Se muestran una sola vez y se guarda solo su hash; cada uno sirve una vez.
const hash = (code) => crypto.createHash('sha256').update(code).digest('hex');
const normalize = (code) => String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function newBackupCodes(db, userId, count = 10) {
  const codes = Array.from({ length: count }, () => {
    const raw = crypto.randomBytes(5).toString('hex'); // 10 caracteres
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  db.prepare('DELETE FROM backup_codes WHERE user_id = ?').run(userId);
  const ins = db.prepare('INSERT INTO backup_codes (user_id, code_hash) VALUES (?, ?)');
  for (const c of codes) ins.run(userId, hash(normalize(c)));
  return codes;
}

/** Si el código es uno de respaldo válido, lo gasta y devuelve true. */
export function useBackupCode(db, userId, code) {
  const clean = normalize(code);
  if (clean.length !== 10) return false;
  return db.prepare('DELETE FROM backup_codes WHERE user_id = ? AND code_hash = ?').run(userId, hash(clean)).changes > 0;
}

export const backupCodesLeft = (db, userId) => db.prepare('SELECT COUNT(*) AS n FROM backup_codes WHERE user_id = ?').get(userId).n;
