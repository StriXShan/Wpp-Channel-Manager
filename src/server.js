import { config } from './config.js';
import { openDb } from './db.js';
import { WhatsAppManager } from './whatsapp.js';
import { Scheduler } from './scheduler.js';
import { createApp } from './app.js';
import { notifyFailure } from './alerts.js';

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

const app = createApp({ db, wa, config });
app.listen(config.port, config.host, () => {
  console.log(`Panel en http://localhost:${config.port} (zona horaria ${config.timezone})`);
  const noUsers = db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
  if (noUsers) console.log(`Primer uso: el código de instalación para crear el administrador es ${config.setupToken}`);
});

await wa.restoreAll(db.prepare('SELECT id FROM numbers').all().map((n) => n.id));
scheduler.start(config.schedulerIntervalMs);
