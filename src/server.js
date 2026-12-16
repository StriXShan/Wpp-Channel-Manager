import { config } from './config.js';
import { cleanupDb, openDb } from './db.js';
import { WhatsAppManager } from './whatsapp.js';
import { Scheduler } from './scheduler.js';
import { createApp } from './app.js';
import { notifyFailure } from './alerts.js';
import { syncConnections } from './connections.js';
import { backfillThumbs } from './images.js';

const db = openDb(config.dbPath);
const wa = new WhatsAppManager({
  sessionsDir: config.sessionsDir,
  onPhone: (id, phone) => db.prepare('UPDATE numbers SET phone = ? WHERE id = ?').run(phone, id),
});
const scheduler = new Scheduler({
  db,
  wa,
  uploadsDir: config.uploadsDir,
  maxDelayMinutes: config.maxDelayMinutes,
  onFail: (postId, reason) => notifyFailure(db, postId, reason),
});

const app = createApp({ db, wa, config, onPostsChanged: () => scheduler.poke() });
app.listen(config.port, config.host, () => {
  console.log(`Panel en http://localhost:${config.port} (zona horaria ${config.timezone})`);
  const noUsers = db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
  if (noUsers) console.log(`Primer uso: el código de instalación para crear el administrador es ${config.setupToken}`);
});

// Los números de cuentas vencidas arrancan en pausa; el resto se reconecta.
const expiredNumbers = db
  .prepare('SELECT n.id FROM numbers n JOIN accounts a ON a.id = n.account_id WHERE a.expires_at IS NOT NULL AND a.expires_at < ?')
  .all(Date.now())
  .map((n) => n.id);
for (const id of expiredNumbers) wa.pause(id);
await wa.restoreAll(db.prepare('SELECT id FROM numbers').all().map((n) => n.id).filter((id) => !expiredNumbers.includes(id)));
// Cada minuto: pausa los que vencieron y reanuda los que se renovaron.
setInterval(() => syncConnections(db, wa).catch((err) => console.error('sync', err)), 60000);
// Una vez por día: limpieza de sesiones vencidas.
setInterval(() => cleanupDb(db), 24 * 3600 * 1000);
scheduler.start(config.schedulerIntervalMs);
// Miniaturas de las imágenes subidas antes de que existieran, de a una y sin apuro.
setTimeout(() => backfillThumbs(db, config.uploadsDir).then((n) => n && console.log(`Miniaturas creadas: ${n}`)).catch(() => {}), 10000);
