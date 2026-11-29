import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'editor')),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS numbers (
  id INTEGER PRIMARY KEY,
  label TEXT NOT NULL,
  phone TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS channels (
  id INTEGER PRIMARY KEY,
  number_id INTEGER NOT NULL REFERENCES numbers(id) ON DELETE CASCADE,
  jid TEXT NOT NULL,
  name TEXT NOT NULL,
  invite TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (number_id, jid)
);
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('text', 'image', 'poll')),
  text TEXT NOT NULL DEFAULT '',
  image_path TEXT,
  poll_options TEXT,
  poll_multi INTEGER NOT NULL DEFAULT 0,
  scheduled_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('scheduled', 'sending', 'sent', 'failed', 'cancelled')),
  error TEXT,
  sent_at INTEGER,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS posts_due ON posts (status, scheduled_at);
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  -- Último instante en que la cuenta puede usarse. NULL = no vence.
  expires_at INTEGER,
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
-- Qué cliente subió cada imagen, para no mostrarla a otros clientes.
CREATE TABLE IF NOT EXISTS uploads (
  name TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
-- Avisos de publicaciones fallidas para quien está "arriba" del autor.
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL,
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER,
  -- off: sin canal externo · pending · sent · error · no_contact
  external_status TEXT NOT NULL DEFAULT 'off'
);
CREATE INDEX IF NOT EXISTS alerts_user ON alerts (user_id, read_at);
`;

export function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userCols.includes('totp_secret')) db.exec('ALTER TABLE users ADD COLUMN totp_secret TEXT');
  // Mail o WhatsApp donde recibir avisos de fallas (cuando se active el canal externo).
  if (!userCols.includes('alert_contact')) db.exec('ALTER TABLE users ADD COLUMN alert_contact TEXT');
  const postCols = db.prepare('PRAGMA table_info(posts)').all().map((c) => c.name);
  // Índice de la opción correcta cuando la encuesta es un cuestionario.
  if (!postCols.includes('poll_correct')) db.exec('ALTER TABLE posts ADD COLUMN poll_correct INTEGER');
  // Texto opcional al pie de la imagen que va arriba de una encuesta.
  if (!postCols.includes('image_caption')) db.exec('ALTER TABLE posts ADD COLUMN image_caption TEXT');
  migrateAccounts(db);
  migrateLibrary(db);
  migrateStorage(db);
  // Índices para las búsquedas de todos los días (después de las migraciones,
  // porque algunas columnas se agregan ahí).
  db.exec(`
    CREATE INDEX IF NOT EXISTS posts_channel ON posts (channel_id);
    CREATE INDEX IF NOT EXISTS posts_author ON posts (created_by);
    CREATE INDEX IF NOT EXISTS posts_image ON posts (image_path);
    CREATE INDEX IF NOT EXISTS numbers_account ON numbers (account_id);
    CREATE INDEX IF NOT EXISTS numbers_owner ON numbers (owner_id);
    CREATE INDEX IF NOT EXISTS uploads_account ON uploads (account_id);
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
  `);
  cleanupDb(db);
  // Si el proceso se cortó en medio de un envío no sabemos si salió: se marca
  // como fallida para que alguien revise el canal antes de reintentar.
  db.prepare(
    "UPDATE posts SET status = 'failed', error = 'El sistema se reinició durante el envío. Revisá el canal antes de reintentar.' WHERE status = 'sending'"
  ).run();
  return db;
}

/** Borra las sesiones vencidas (nadie las puede usar y la tabla solo crece). */
export function cleanupDb(db, now = Date.now()) {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
}

/**
 * Cuentas de cliente. Todo lo que existía antes (usuarios, números, imágenes)
 * pasa a la "Cuenta principal", que no vence, y el primer administrador queda
 * como superadministrador: el único que crea clientes y les extiende la fecha.
 */
function migrateAccounts(db) {
  const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  if (!cols('users').includes('account_id')) {
    db.exec('ALTER TABLE users ADD COLUMN account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE');
  }
  if (!cols('users').includes('superadmin')) db.exec('ALTER TABLE users ADD COLUMN superadmin INTEGER NOT NULL DEFAULT 0');
  if (!cols('numbers').includes('account_id')) {
    db.exec('ALTER TABLE numbers ADD COLUMN account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE');
  }
  // Cuántos usuarios puede tener el cliente además de su administrador
  // principal (el que creó el superadmin). NULL = sin límite.
  // Dueño del número: NULL = de toda la cuenta (lo usan todos). Si el dueño se
  // borra, el número pasa a ser de la cuenta.
  if (!cols('numbers').includes('owner_id')) db.exec('ALTER TABLE numbers ADD COLUMN owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
  // Cuántos números puede tener a su nombre cada usuario. NULL = sin límite.
  if (!cols('accounts').includes('numbers_per_user')) db.exec('ALTER TABLE accounts ADD COLUMN numbers_per_user INTEGER');
  if (!cols('accounts').includes('user_limit')) db.exec('ALTER TABLE accounts ADD COLUMN user_limit INTEGER');
  // Plan que paga el cliente (solo informativo: el cobro es por fuera).
  // plan_users = usuarios incluidos en el precio; lo que pase de ahí son extras.
  for (const [col, type] of [['plan_name', 'TEXT'], ['plan_price', 'REAL'], ['plan_users', 'INTEGER'], ['extra_user_price', 'REAL']]) {
    if (!cols('accounts').includes(col)) db.exec(`ALTER TABLE accounts ADD COLUMN ${col} ${type}`);
  }
  db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.exec(`CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, user_id INTEGER, username TEXT, ip TEXT, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT ''
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS backup_codes (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, code_hash TEXT NOT NULL, PRIMARY KEY (user_id, code_hash)
  )`);
  // Planes modelo que el superadmin arma para no cargar los precios cada vez.
  // Al asignarlo, los valores se copian al cliente: cambiar un plan modelo no
  // cambia lo que ya paga cada uno.
  db.exec(`CREATE TABLE IF NOT EXISTS plans (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    price REAL,
    users INTEGER NOT NULL DEFAULT 2,
    numbers_per_user INTEGER NOT NULL DEFAULT 2,
    extra_user_price REAL,
    created_at INTEGER NOT NULL
  )`);
  if (!cols('plans').includes('numbers_per_user')) db.exec('ALTER TABLE plans ADD COLUMN numbers_per_user INTEGER NOT NULL DEFAULT 2');
  const orphans =
    db.prepare('SELECT COUNT(*) AS n FROM users WHERE account_id IS NULL').get().n +
    db.prepare('SELECT COUNT(*) AS n FROM numbers WHERE account_id IS NULL').get().n;
  if (!orphans) return;
  let main = db.prepare('SELECT id FROM accounts ORDER BY id LIMIT 1').get();
  if (!main) {
    main = { id: db.prepare("INSERT INTO accounts (name, expires_at, created_at) VALUES ('Cuenta principal', NULL, ?)").run(Date.now()).lastInsertRowid };
  }
  db.prepare('UPDATE users SET account_id = ? WHERE account_id IS NULL').run(main.id);
  db.prepare('UPDATE numbers SET account_id = ? WHERE account_id IS NULL').run(main.id);
  db.prepare('INSERT OR IGNORE INTO uploads (name, account_id, created_at) SELECT image_path, ?, ? FROM posts WHERE image_path IS NOT NULL').run(main.id, Date.now());
  if (!db.prepare('SELECT COUNT(*) AS n FROM users WHERE superadmin = 1').get().n) {
    db.prepare("UPDATE users SET superadmin = 1 WHERE id = (SELECT MIN(id) FROM users WHERE role = 'admin')").run();
  }
}

/**
 * Lugares de usuario de una cuenta: el administrador principal no cuenta, así
 * que un cliente con límite 2 tiene su admin más 2 usuarios.
 */
export function userSeats(db, accountId) {
  const acc = db.prepare('SELECT user_limit FROM accounts WHERE id = ?').get(accountId);
  const used = Math.max(0, db.prepare('SELECT COUNT(*) AS n FROM users WHERE account_id = ?').get(accountId).n - 1);
  const limit = acc?.user_limit ?? null;
  return { used, limit, full: limit !== null && used >= limit };
}

/** Resumen del plan de una cuenta: incluidos, extras y total por mes. */
export function planSummary(acc) {
  const included = acc.plan_users ?? acc.user_limit ?? 0;
  const extras = acc.user_limit === null || acc.user_limit === undefined ? 0 : Math.max(0, acc.user_limit - included);
  const base = acc.plan_price ?? null;
  const extraPrice = acc.extra_user_price ?? null;
  const total = base === null ? null : base + extras * (extraPrice ?? 0);
  return { name: acc.plan_name || null, base, extraPrice, included, extras, total };
}

export const getSetting = (db, key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? '';
export const setSetting = (db, key, value) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);

/** Una cuenta está vencida cuando pasó su fecha. La de un superadmin nunca. */
export function isExpired(account, now = Date.now()) {
  return Boolean(account && account.expires_at !== null && account.expires_at !== undefined && account.expires_at < now);
}

/**
 * Biblioteca de contenido: las imágenes subidas quedan guardadas para reusarlas
 * en otras publicaciones. Las que ya existían pasan a la biblioteca.
 */
function migrateLibrary(db) {
  const cols = db.prepare('PRAGMA table_info(uploads)').all().map((c) => c.name);
  if (cols.includes('in_library')) return;
  db.exec(`
    ALTER TABLE uploads ADD COLUMN title TEXT NOT NULL DEFAULT '';
    ALTER TABLE uploads ADD COLUMN in_library INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE uploads ADD COLUMN uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
  `);
}

/**
 * Cupo de imágenes por cuenta: uploads.size guarda lo que pesa cada archivo y
 * accounts.storage_mb el cupo (NULL = 200 MB). La cuenta del superadmin no tiene cupo.
 */
function migrateStorage(db) {
  if (!db.prepare('PRAGMA table_info(uploads)').all().some((c) => c.name === 'size')) db.exec('ALTER TABLE uploads ADD COLUMN size INTEGER');
  if (!db.prepare('PRAGMA table_info(accounts)').all().some((c) => c.name === 'storage_mb')) db.exec('ALTER TABLE accounts ADD COLUMN storage_mb INTEGER');
}
