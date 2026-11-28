// Recuperar el control del panel desde el servidor (por SSH), por ejemplo si
// robaron el usuario del superadministrador o se perdió el celular de los dos pasos.
//
//   node scripts/recover.js                 → muestra los superadmins actuales
//   node scripts/recover.js jefe            → nueva contraseña para "jefe", sin dos pasos,
//                                             superadmin, y cierra las sesiones de la cuenta principal
//   node scripts/recover.js jefe --solo     → además le saca el superadmin a todos los demás
//
// En el VPS: cd /opt/wcm && sudo -u wcm DATA_DIR=/var/lib/wcm node scripts/recover.js jefe
import crypto from 'node:crypto';
import { config } from '../src/config.js';
import { openDb } from '../src/db.js';
import { hashPassword } from '../src/auth.js';
import { audit } from '../src/audit.js';

const args = process.argv.slice(2);
const solo = args.includes('--solo');
const username = args.find((a) => !a.startsWith('--'))?.trim().toLowerCase();

const db = openDb(config.dbPath);
const superadmins = () => db.prepare('SELECT id, username, totp_secret IS NOT NULL AS has2fa FROM users WHERE superadmin = 1 ORDER BY id').all();

if (!username) {
  console.log(`Base de datos: ${config.dbPath}`);
  console.log('Superadministradores:');
  for (const s of superadmins()) console.log(`  - ${s.username}${s.has2fa ? ' (con dos pasos)' : ''}`);
  console.log('\nUso: node scripts/recover.js <usuario> [--solo]');
  process.exit(0);
}

const main = db.prepare('SELECT MIN(id) AS id FROM accounts').get().id;
if (!main) {
  console.error('Todavía no hay cuentas: entrá al panel y usá el código de instalación.');
  process.exit(1);
}

const password = crypto.randomBytes(12).toString('base64url');
let user = db.prepare('SELECT id, account_id FROM users WHERE username = ?').get(username);
if (user && user.account_id !== main) {
  console.error(`"${username}" es un usuario de un cliente. Usá un usuario de la cuenta principal o uno nuevo.`);
  process.exit(1);
}

db.exec('BEGIN');
if (user) {
  db.prepare("UPDATE users SET password_hash = ?, totp_secret = NULL, role = 'admin', superadmin = 1 WHERE id = ?").run(hashPassword(password), user.id);
  db.prepare('DELETE FROM backup_codes WHERE user_id = ?').run(user.id);
} else {
  const id = db
    .prepare("INSERT INTO users (username, name, password_hash, role, account_id, superadmin, created_at) VALUES (?, ?, ?, 'admin', ?, 1, ?)")
    .run(username, username, hashPassword(password), main, Date.now()).lastInsertRowid;
  user = { id };
}
// Saca a cualquiera que esté adentro de la cuenta principal (incluido un intruso).
const closed = db.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE account_id = ?)').run(main).changes;
const others = superadmins().filter((s) => s.id !== user.id);
if (solo) db.prepare('UPDATE users SET superadmin = 0 WHERE superadmin = 1 AND id != ?').run(user.id);
audit(db, {
  user: { id: user.id, username },
  action: 'recuperacion',
  detail: `Desde el servidor: contraseña nueva, sin dos pasos, ${closed} sesión(es) cerradas${solo && others.length ? `, se quitó superadmin a ${others.map((o) => o.username).join(', ')}` : ''}`,
});
db.exec('COMMIT');

console.log(`Listo. Entrá como "${username}" con esta contraseña: ${password}`);
console.log(`Se cerraron ${closed} sesión(es) de la cuenta principal.`);
if (others.length) {
  console.log(solo
    ? `Se les quitó el superadmin a: ${others.map((o) => o.username).join(', ')}.`
    : `Otros superadmins: ${others.map((o) => o.username).join(', ')}. Si alguno no es tuyo, corré de nuevo con --solo.`);
}
console.log('Después: cambiá la contraseña en "Mi cuenta", activá los dos pasos y revisá Clientes → Registro de actividad.');
console.log('Si el login dice "demasiados intentos", reiniciá el servicio: systemctl restart wcm');
