import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_STORAGE_MB = 200;
const MB = 1024 * 1024;

/** Cupo en bytes de una cuenta, o null si no tiene (la del superadmin). */
export function storageLimit(db, accountId) {
  const acc = db
    .prepare('SELECT storage_mb, EXISTS (SELECT 1 FROM users u WHERE u.account_id = a.id AND u.superadmin = 1) AS own FROM accounts a WHERE a.id = ?')
    .get(accountId);
  if (!acc || acc.own) return null;
  return (acc.storage_mb ?? DEFAULT_STORAGE_MB) * MB;
}

/**
 * Lo que ocupan las imágenes de una cuenta. De paso borra las que ya no sirven
 * (sacadas de la biblioteca y sin ninguna publicación que las use) y completa el
 * tamaño de las que se subieron antes de que existiera el cupo.
 */
export function storageUsed(db, uploadsDir, accountId) {
  const orphans = db
    .prepare('SELECT name FROM uploads WHERE account_id = ? AND in_library = 0 AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.image_path = uploads.name)')
    .all(accountId);
  for (const o of orphans) {
    db.prepare('DELETE FROM uploads WHERE name = ?').run(o.name);
    fs.rmSync(path.join(uploadsDir, o.name), { force: true });
    fs.rmSync(path.join(uploadsDir, 'thumbs', `${path.parse(o.name).name}.webp`), { force: true });
  }
  for (const u of db.prepare('SELECT name FROM uploads WHERE account_id = ? AND size IS NULL').all(accountId)) {
    let size = 0;
    try {
      size = fs.statSync(path.join(uploadsDir, u.name)).size;
    } catch {}
    db.prepare('UPDATE uploads SET size = ? WHERE name = ?').run(size, u.name);
  }
  return db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM uploads WHERE account_id = ?').get(accountId).n;
}

export function storageInfo(db, uploadsDir, accountId) {
  const used = storageUsed(db, uploadsDir, accountId);
  const limit = storageLimit(db, accountId);
  return {
    used,
    limit,
    usedMb: Math.round((used / MB) * 10) / 10,
    limitMb: limit === null ? null : Math.round(limit / MB),
    percent: limit ? Math.min(100, Math.round((used / limit) * 100)) : 0,
    full: limit !== null && used >= limit,
  };
}

/** ¿Entra un archivo más de este tamaño? */
export function fitsInStorage(db, uploadsDir, accountId, bytes) {
  const limit = storageLimit(db, accountId);
  return limit === null || storageUsed(db, uploadsDir, accountId) + bytes <= limit;
}

export const FULL_MSG = (limitMb) =>
  `Llegaste al límite de ${limitMb} MB de imágenes de tu cuenta. Borrá imágenes que ya no uses en la Biblioteca y volvé a intentar.`;
