import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import {
  checkPassword,
  createSession,
  currentSession,
  destroySession,
  hashPassword,
  loadUser,
  requireAdmin,
  requireLogin,
  requireSuperadmin,
} from './auth.js';
import { getSetting, isExpired, planSummary, setSetting, userSeats } from './db.js';
import { syncConnections } from './connections.js';
import { MISSING_IMAGE_MSG, imageMissing } from './scheduler.js';
import { DEFAULT_STORAGE_MB, FULL_MSG, fitsInStorage, storageInfo, storageLimit } from './storage.js';
import { ensureThumb, makeThumb, removeThumb, stripImageMetadata } from './images.js';
import { audit, backupCodesLeft, newBackupCodes, useBackupCode } from './audit.js';
import { newSecret, setupQr, verifyCode } from './totp.js';
import { LoginLimiter, sameOrigin, securityHeaders } from './security.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const STATUS_LABELS = {
  scheduled: 'Programada',
  sending: 'Enviando',
  sent: 'Publicada',
  failed: 'Falló',
  cancelled: 'Cancelada',
};
const TYPE_LABELS = { text: 'Texto', image: 'Imagen', poll: 'Encuesta' };
const NUMBER_STATES = {
  open: 'Conectado',
  qr: 'Esperando escaneo',
  connecting: 'Conectando…',
  paused: 'En pausa (cuenta vencida)',
  unlinked: 'Sin vincular',
};

export function createApp({ db, wa, config, onPostsChanged = () => {} }) {
  const app = express();
  fs.mkdirSync(config.uploadsDir, { recursive: true });

  const upload = multer({
    storage: multer.diskStorage({
      destination: config.uploadsDir,
      filename: (req, file, cb) => {
        const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }[file.mimetype] || '';
        cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
      },
    }),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (req, file, cb) => cb(null, ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)),
  });

  const dateFmt = new Intl.DateTimeFormat('es-AR', {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: config.timezone,
  });
  const dayFmt = new Intl.DateTimeFormat('es-AR', {
    weekday: 'long', day: 'numeric', month: 'long', timeZone: config.timezone,
  });
  // Si la fecha no es de este año se muestra el año (ej. un vencimiento a 12 meses).
  const dayYearFmt = new Intl.DateTimeFormat('es-AR', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: config.timezone,
  });
  const yearFmt = new Intl.DateTimeFormat('es-AR', { year: 'numeric', timeZone: config.timezone });
  const fmtDay = (ms) => {
    const d = new Date(ms);
    return (yearFmt.format(d) === yearFmt.format(new Date()) ? dayFmt : dayYearFmt).format(d);
  };
  const calFmt = new Intl.DateTimeFormat('es-AR', { day: 'numeric', month: 'short', timeZone: config.timezone });
  const WEEKDAYS = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
  const timeFmt = new Intl.DateTimeFormat('es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: config.timezone });

  app.set('view engine', 'ejs');
  app.set('views', path.join(root, 'views'));
  app.disable('x-powered-by');
  // Detrás de Caddy o Nginx en el mismo servidor, para ver la IP real.
  // Con Docker el proxy llega desde la red interna: ver TRUST_PROXY en el README.
  app.set('trust proxy', config.trustProxy || 'loopback');
  app.use(securityHeaders);
  // Con HTTPS (en el VPS) el navegador recuerda que este sitio solo va por HTTPS.
  // Se empieza con un día; se puede alargar cuando todo esté estable.
  if (config.secureCookies) app.use((req, res, next) => (res.set('Strict-Transport-Security', 'max-age=86400'), next()));
  app.use(sameOrigin);
  app.use(express.urlencoded({ extended: false }));
  app.use('/static', express.static(path.join(root, 'public')));
  app.use(loadUser(db));
  app.use((req, res, next) => {
    Object.assign(res.locals, {
      path: req.path,
      STATUS_LABELS,
      TYPE_LABELS,
      NUMBER_STATES,
      fmtDate: (ms) => dateFmt.format(new Date(ms)),
      fmtDay,
      fmtTime: (ms) => timeFmt.format(new Date(ms)),
      toInput: (ms) => {
        if (!ms) return '';
        const d = new Date(ms);
        const pad = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
      },
      flash: req.query.ok || null,
      flashError: req.query.err || null,
      accountNotice: accountNotice(req.user),
      unreadAlerts: req.user ? db.prepare('SELECT COUNT(*) AS n FROM alerts WHERE user_id = ? AND read_at IS NULL').get(req.user.id).n : 0,
    });
    next();
  });

  // Días de calendario entre hoy y el día de vencimiento (0 = vence hoy).
  const daysUntil = (ms) => {
    const day = (t) => { const d = new Date(t); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()); };
    return Math.round((day(ms) - day(Date.now())) / 86400000);
  };

  // Aviso arriba del panel cuando a la cuenta le quedan pocos días.
  function accountNotice(user) {
    if (user?.superadmin && !user.has2fa) {
      return 'Sos superadministrador y no tenés la verificación en dos pasos. Activala en "Mi cuenta": si te roban la contraseña, sin el celular no pueden entrar.';
    }
    if (!user || user.superadmin || user.account_expires_at === null || user.account_expires_at === undefined) return null;
    const days = daysUntil(user.account_expires_at);
    if (days > 7) return null;
    const when = fmtDay(user.account_expires_at);
    if (days === 0) return 'La cuenta vence hoy a la medianoche. Después nadie de la cuenta va a poder entrar ni se van a publicar las programadas.';
    return `La cuenta vence ${days === 1 ? 'mañana' : `en ${days} días`} (${when}). Para renovarla, hablá con quien te dio el acceso.`;
  }

  // Toda acción de administración queda en el registro de actividad, con el
  // mensaje que vio quien la hizo (por ejemplo: 'Cliente "X" creado').
  const AUDITED = /^\/(clients|users|numbers)(\/|$)/;
  app.use((req, res, next) => {
    if (req.method !== 'POST' || !AUDITED.test(req.path)) return next();
    res.on('finish', () => {
      if (!req.user) return;
      let detail = '';
      try {
        const loc = new URL(res.get('location') || '', 'http://x');
        detail = loc.searchParams.get('ok') || (loc.searchParams.get('err') ? `Rechazado: ${loc.searchParams.get('err')}` : '');
      } catch {}
      audit(db, { user: req.user, ip: req.ip, action: req.path.replace(/\/\d+/g, '/:id'), detail: detail || `respuesta ${res.statusCode}` });
    });
    next();
  });

  const hasUsers = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0;
  // Contacto de ventas por Telegram: se guarda solo el usuario (sin @ ni t.me/).
  const telegramHandle = (v) => {
    const h = String(v || '').trim().replace(/^(https?:\/\/)?(www\.)?(t\.me|telegram\.me)\//i, '').replace(/^@/, '').replace(/\/+$/, '');
    return /^[A-Za-z0-9_]{5,32}$/.test(h) ? h : null;
  };
  // Valores viejos (de antes de Telegram) se muestran tal cual, sin link.
  const contactInfo = (v) => {
    if (!v) return null;
    const h = telegramHandle(v);
    return h ? { handle: h, url: `https://t.me/${h}`, text: `@${h}` } : { text: v };
  };
  const back = (res, url, msg, isError = false) =>
    res.redirect(`${url}${url.includes('?') ? '&' : '?'}${isError ? 'err' : 'ok'}=${encodeURIComponent(msg)}`);

  // ---------- Primer uso y sesión ----------

  app.get('/setup', (req, res) => {
    if (hasUsers()) return res.redirect('/login');
    res.render('setup', { error: null });
  });

  // El código de instalación evita que alguien que entre antes al servidor
  // recién instalado se cree el primer administrador.
  const setupTokenOk = (given) => {
    const a = Buffer.from(String(given || '').trim());
    const b = Buffer.from(config.setupToken || '');
    return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  app.post('/setup', (req, res) => {
    if (hasUsers()) return res.redirect('/login');
    if (!setupTokenOk(req.body.setup_token)) {
      return res.status(403).render('setup', { error: 'El código de instalación no es correcto. Lo encontrás en los registros del servidor.' });
    }
    const { username, password } = req.body;
    if (!username || !password || password.length < 8) {
      return res.render('setup', { error: 'Completá todos los campos. La contraseña necesita al menos 8 caracteres.' });
    }
    const account =
      db.prepare('SELECT id FROM accounts ORDER BY id LIMIT 1').get() ||
      { id: db.prepare("INSERT INTO accounts (name, expires_at, created_at) VALUES ('Cuenta principal', NULL, ?)").run(Date.now()).lastInsertRowid };
    // Quien instala el sistema es el superadministrador: maneja los clientes.
    const r = db
      .prepare("INSERT INTO users (username, name, password_hash, role, account_id, superadmin, created_at) VALUES (?, ?, ?, 'admin', ?, 1, ?)")
      .run(username.trim().toLowerCase(), username.trim().toLowerCase(), hashPassword(password), account.id, Date.now());
    createSession(db, res, r.lastInsertRowid, config.secureCookies);
    res.redirect('/numbers');
  });

  app.get('/login', (req, res) => {
    if (!hasUsers()) return res.redirect('/setup');
    if (req.user) return res.redirect('/');
    res.render('login', { error: req.query.expired ? EXPIRED_MSG : null });
  });

  const limiter = new LoginLimiter();
  const EXPIRED_MSG = 'La cuenta está desactivada. Para seguir usando el panel, pedí que te la vuelvan a activar.';
  const accountExpired = (user) =>
    !user.superadmin && isExpired(db.prepare('SELECT expires_at FROM accounts WHERE id = ?').get(user.account_id));
  const DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString('hex'));

  app.post('/login', (req, res) => {
    const username = String(req.body.username || '').trim().toLowerCase();
    if (limiter.isBlocked(req.ip, username)) {
      return res.status(429).render('login', { error: 'Demasiados intentos fallidos. Esperá 15 minutos y probá de nuevo.' });
    }
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    // Con un usuario inexistente se compara igual contra un hash de relleno,
    // así la demora no delata qué usuarios existen.
    if (!checkPassword(String(req.body.password || ''), user?.password_hash || DUMMY_HASH) || !user) {
      limiter.fail(req.ip, username);
      if (user) audit(db, { user, ip: req.ip, action: 'login_fallido', detail: 'Contraseña incorrecta' });
      return res.status(401).render('login', { error: 'Usuario o contraseña incorrectos.' });
    }
    limiter.reset(req.ip, username);
    if (accountExpired(user)) return res.status(403).render('login', { error: EXPIRED_MSG });
    if (user.totp_secret) {
      // Contraseña correcta: falta el código de la app de verificación.
      const token = crypto.randomBytes(24).toString('hex');
      for (const [t, p] of pending2fa) if (p.expires < Date.now()) pending2fa.delete(t);
      pending2fa.set(token, { userId: user.id, username, expires: Date.now() + 5 * 60000 });
      return res.render('login-2fa', { token, error: null });
    }
    createSession(db, res, user.id, config.secureCookies);
    audit(db, { user, ip: req.ip, action: 'login' });
    res.redirect('/');
  });

  const pending2fa = new Map();

  app.post('/login/2fa', (req, res) => {
    const token = String(req.body.token || '');
    const p = pending2fa.get(token);
    if (!p || p.expires < Date.now()) {
      pending2fa.delete(token);
      return res.status(401).render('login', { error: 'Pasó demasiado tiempo. Ingresá de nuevo.' });
    }
    if (limiter.isBlocked(req.ip, p.username)) {
      pending2fa.delete(token);
      return res.status(429).render('login', { error: 'Demasiados intentos fallidos. Esperá 15 minutos y probá de nuevo.' });
    }
    const user = db.prepare('SELECT id, username, totp_secret FROM users WHERE id = ?').get(p.userId);
    const totpOk = user?.totp_secret && verifyCode(user.totp_secret, req.body.code);
    // Si perdió el celular, puede entrar con uno de sus códigos de respaldo.
    const backupOk = !totpOk && user?.totp_secret && useBackupCode(db, user.id, req.body.code);
    if (!totpOk && !backupOk) {
      limiter.fail(req.ip, p.username);
      if (user) audit(db, { user, ip: req.ip, action: 'login_fallido', detail: 'Código de dos pasos incorrecto' });
      return res.status(401).render('login-2fa', { token, error: 'Código incorrecto. Fijate que la hora del celular esté bien.' });
    }
    pending2fa.delete(token);
    limiter.reset(req.ip, p.username);
    createSession(db, res, user.id, config.secureCookies);
    audit(db, { user, ip: req.ip, action: 'login', detail: backupOk ? `Con código de respaldo (quedan ${backupCodesLeft(db, user.id)})` : '' });
    res.redirect('/');
  });

  app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));

  // ---------- Mi cuenta ----------

  const accountData = (req) => db.prepare('SELECT id, username, totp_secret FROM users WHERE id = ?').get(req.user.id);

  const accountView = (req, extra) => ({
    error: null,
    newCodes: null,
    codesLeft: backupCodesLeft(db, req.user.id),
    sessions: db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?').get(req.user.id, Date.now()).n,
    logins: db
      .prepare("SELECT at, ip, action, detail FROM audit WHERE user_id = ? AND action IN ('login', 'login_fallido') ORDER BY id DESC LIMIT 8")
      .all(req.user.id),
    ...extra,
  });

  app.get('/help', requireLogin, (req, res) => res.render('help'));

  app.get('/account', requireLogin, async (req, res) => {
    const me = accountData(req);
    let setup = null;
    if (!me.totp_secret) {
      const secret = newSecret();
      setup = { secret, qr: await setupQr(secret, me.username) };
    }
    res.render('account', accountView(req, { has2fa: Boolean(me.totp_secret), setup }));
  });

  app.post('/account/backup-codes', requireLogin, (req, res) => {
    const me = accountData(req);
    if (!me.totp_secret || !verifyCode(me.totp_secret, req.body.code)) return back(res, '/account', 'Código incorrecto.', true);
    const newCodes = newBackupCodes(db, req.user.id);
    audit(db, { user: req.user, ip: req.ip, action: 'codigos_respaldo', detail: 'Generó códigos nuevos' });
    res.render('account', accountView(req, { has2fa: true, setup: null, newCodes }));
  });

  // Cierra la sesión en todos los otros dispositivos (por si quedó abierta en otro lado).
  app.post('/account/sessions/close', requireLogin, (req, res) => {
    const r = db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(req.user.id, currentSession(req));
    audit(db, { user: req.user, ip: req.ip, action: 'sesiones_cerradas', detail: `${r.changes} sesión(es)` });
    back(res, '/account', r.changes ? `Se cerraron ${r.changes} sesión(es) en otros dispositivos.` : 'No había otras sesiones abiertas.');
  });

  app.post('/account/2fa/enable', requireLogin, async (req, res) => {
    const secret = String(req.body.secret || '');
    if (!/^[A-Z2-7]{32}$/.test(secret) || !verifyCode(secret, req.body.code)) {
      const me = accountData(req);
      return res.status(400).render('account', accountView(req, {
        has2fa: false,
        setup: { secret, qr: await setupQr(secret, me.username) },
        error: 'El código no coincide. Probá con el siguiente que muestre la app.',
      }));
    }
    db.prepare('UPDATE users SET totp_secret = ? WHERE id = ?').run(secret, req.user.id);
    const newCodes = newBackupCodes(db, req.user.id);
    audit(db, { user: req.user, ip: req.ip, action: 'dos_pasos', detail: 'Activó la verificación en dos pasos' });
    res.render('account', accountView(req, { has2fa: true, setup: null, newCodes }));
  });

  app.post('/account/2fa/disable', requireLogin, (req, res) => {
    const me = accountData(req);
    if (!me.totp_secret || !verifyCode(me.totp_secret, req.body.code)) {
      return back(res, '/account', 'Código incorrecto.', true);
    }
    db.prepare('UPDATE users SET totp_secret = NULL WHERE id = ?').run(req.user.id);
    db.prepare('DELETE FROM backup_codes WHERE user_id = ?').run(req.user.id);
    audit(db, { user: req.user, ip: req.ip, action: 'dos_pasos', detail: 'Desactivó la verificación en dos pasos' });
    back(res, '/account', 'Verificación en dos pasos desactivada.');
  });

  // ---------- Avisos de fallas ----------

  app.get('/alerts', requireLogin, (req, res) => {
    const alerts = db
      .prepare(
        `SELECT al.*, (n.account_id = ?) AS own FROM alerts al
         LEFT JOIN posts p ON p.id = al.post_id LEFT JOIN channels c ON c.id = p.channel_id LEFT JOIN numbers n ON n.id = c.number_id
         WHERE al.user_id = ? ORDER BY al.id DESC LIMIT 100`
      )
      .all(req.user.account_id, req.user.id);
    res.render('alerts', { alerts });
  });

  app.post('/alerts/read', requireLogin, (req, res) => {
    db.prepare('UPDATE alerts SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(Date.now(), req.user.id);
    back(res, '/alerts', 'Avisos marcados como leídos.');
  });

  app.post('/account/password', requireLogin, (req, res) => {
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    const next = String(req.body.new_password || '');
    if (!checkPassword(String(req.body.current_password || ''), row.password_hash)) {
      return back(res, '/account', 'La contraseña actual no es correcta.', true);
    }
    if (next.length < 8) return back(res, '/account', 'La nueva contraseña necesita al menos 8 caracteres.', true);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), req.user.id);
    // Si alguien tenía la contraseña vieja y una sesión abierta, queda afuera.
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(req.user.id, currentSession(req));
    audit(db, { user: req.user, ip: req.ip, action: 'contrasena', detail: 'Cambió su contraseña' });
    back(res, '/account', 'Contraseña cambiada. Se cerraron tus sesiones en otros dispositivos.');
  });

  app.post('/logout', (req, res) => {
    destroySession(db, req, res);
    res.redirect('/login');
  });

  app.get('/', requireLogin, (req, res) => res.redirect('/posts'));

  app.get('/uploads/:file', requireLogin, (req, res) => {
    const file = path.basename(req.params.file);
    // Cada cliente ve solo las imágenes que subió su cuenta.
    if (!db.prepare('SELECT 1 FROM uploads WHERE name = ? AND account_id = ?').get(file, req.user.account_id)) {
      return res.status(404).end();
    }
    res.sendFile(path.join(config.uploadsDir, file), (err) => err && res.status(404).end());
  });

  // Miniatura de una imagen (copia chica para grillas y listas). Si no se puede
  // crear, se manda la original para que igual se vea.
  app.get('/thumbs/:file', requireLogin, async (req, res) => {
    const file = path.basename(req.params.file);
    if (!UPLOAD_NAME.test(file) || !db.prepare('SELECT 1 FROM uploads WHERE name = ? AND account_id = ?').get(file, req.user.account_id)) {
      return res.status(404).end();
    }
    let target;
    try {
      target = await ensureThumb(config.uploadsDir, file);
    } catch {
      target = path.join(config.uploadsDir, file);
    }
    // El nombre de cada imagen es único y no cambia: el navegador la puede guardar.
    res.set('Cache-Control', 'private, max-age=604800, immutable');
    res.sendFile(target, (err) => err && !res.headersSent && res.status(404).end());
  });

  // ---------- Publicaciones ----------

  // Todo lo que sigue se filtra por la cuenta (cliente) de quien está usando
  // el panel: un cliente nunca ve números, canales ni publicaciones de otro.
  // Números que alguien puede usar: el admin, todos los de la cuenta; el resto,
  // los suyos y los compartidos (sin dueño).
  const visibleNumbers = (user, alias = 'n') =>
    user.role === 'admin'
      ? { sql: `${alias}.account_id = ?`, args: [user.account_id] }
      : { sql: `${alias}.account_id = ? AND (${alias}.owner_id IS NULL OR ${alias}.owner_id = ?)`, args: [user.account_id, user.id] };

  const channelOptions = (user) => {
    const v = visibleNumbers(user);
    return db
      .prepare(
        `SELECT c.id, c.name, n.label AS number_label, n.id AS number_id FROM channels c
         JOIN numbers n ON n.id = c.number_id WHERE ${v.sql} ORDER BY n.label, c.name`
      )
      .all(...v.args);
  };

  const MISSING_IMAGE_FORM_MSG = MISSING_IMAGE_MSG.replace('desde Reprogramar', 'acá o elegí otra de la Biblioteca');

  // Solo se aceptan nombres de imagen generados por el panel y que existan en
  // la carpeta de subidas: el campo viene del formulario y no es confiable.
  const UPLOAD_NAME = /^\d+-[0-9a-f]{12}\.(jpg|png|webp)$/;
  const validUpload = (name, accountId) =>
    UPLOAD_NAME.test(name) &&
    Boolean(db.prepare('SELECT 1 FROM uploads WHERE name = ? AND account_id = ?').get(name, accountId)) &&
    fs.existsSync(path.join(config.uploadsDir, name));

  // ---------- Biblioteca de contenido ----------

  // Toda imagen subida (desde la biblioteca o al armar una publicación) queda
  // guardada en la biblioteca de su cuenta para reusarla.
  const titleFrom = (file) => path.parse(String(file.originalname || '')).name.slice(0, 80);
  const fileSize = (file) => {
    try {
      return fs.statSync(file.path).size;
    } catch {
      return 0;
    }
  };
  const saveUpload = (req, file, title) =>
    db
      .prepare('INSERT INTO uploads (name, account_id, created_at, title, in_library, uploaded_by, size) VALUES (?, ?, ?, ?, 1, ?, ?)')
      .run(file.filename, req.user.account_id, Date.now(), (title || titleFrom(file)).trim().slice(0, 80), req.user.id, fileSize(file));
  const storageFullMsg = (accountId) => FULL_MSG(Math.round(storageLimit(db, accountId) / 1048576));

  const libraryImages = (accountId, q = '') =>
    db
      .prepare(
        `SELECT up.name, up.title, up.created_at, up.uploaded_by, u.username AS uploader,
           (SELECT COUNT(*) FROM posts p WHERE p.image_path = up.name) AS uses
         FROM uploads up LEFT JOIN users u ON u.id = up.uploaded_by
         WHERE up.account_id = ? AND up.in_library = 1 AND up.title LIKE ?
         ORDER BY up.created_at DESC`
      )
      .all(accountId, `%${q}%`)
      .filter((img) => fs.existsSync(path.join(config.uploadsDir, img.name)));

  const canManageImage = (user, img) => user.role === 'admin' || img.uploaded_by === user.id;
  const getImage = (name, accountId) =>
    UPLOAD_NAME.test(name) ? db.prepare('SELECT * FROM uploads WHERE name = ? AND account_id = ? AND in_library = 1').get(name, accountId) : null;

  app.get('/library', requireLogin, (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 80);
    res.render('library', {
      images: libraryImages(req.user.account_id, q),
      q,
      canManage: (img) => canManageImage(req.user, img),
      storage: storageInfo(db, config.uploadsDir, req.user.account_id),
    });
  });

  app.post('/library', requireLogin, upload.array('images', 20), async (req, res) => {
    const files = req.files || [];
    if (!files.length) return back(res, '/library', 'Elegí una o más imágenes (JPG, PNG o WEBP, hasta 10 MB).', true);
    const title = String(req.body.title || '').trim();
    let saved = 0;
    let noRoom = 0;
    for (const file of files) {
      try {
        await stripImageMetadata(file.path, file.mimetype);
        // Cupo de la cuenta: lo que no entra no se guarda.
        if (!fitsInStorage(db, config.uploadsDir, req.user.account_id, fileSize(file))) {
          noRoom++;
          await fs.promises.unlink(file.path).catch(() => {});
          continue;
        }
        saveUpload(req, file, files.length === 1 ? title : '');
        await makeThumb(config.uploadsDir, file.filename).catch(() => {});
        saved++;
      } catch {
        await fs.promises.unlink(file.path).catch(() => {});
      }
    }
    if (noRoom && !saved) return back(res, '/library', storageFullMsg(req.user.account_id), true);
    if (!saved) return back(res, '/library', 'No se pudo leer ninguna imagen. Probá con otros archivos.', true);
    const skipped = files.length - saved - noRoom;
    back(
      res,
      '/library',
      `${saved === 1 ? 'Imagen guardada' : saved + ' imágenes guardadas'} en la biblioteca.${skipped ? ` ${skipped} no se pudo leer.` : ''}${noRoom ? ` ${noRoom} no entraron: llegaste al límite de imágenes. Borrá las que ya no uses.` : ''}`,
      noRoom > 0
    );
  });

  app.post('/library/:name/rename', requireLogin, (req, res) => {
    const img = getImage(String(req.params.name), req.user.account_id);
    if (!img || !canManageImage(req.user, img)) return back(res, '/library', 'No se encontró la imagen.', true);
    db.prepare('UPDATE uploads SET title = ? WHERE name = ?').run(String(req.body.title || '').trim().slice(0, 80), img.name);
    back(res, '/library', 'Nombre guardado.');
  });

  app.post('/library/:name/delete', requireLogin, async (req, res) => {
    const img = getImage(String(req.params.name), req.user.account_id);
    if (!img || !canManageImage(req.user, img)) return back(res, '/library', 'No se encontró la imagen.', true);
    const used = db.prepare('SELECT COUNT(*) AS n FROM posts WHERE image_path = ?').get(img.name).n;
    if (used) {
      // La usan publicaciones (programadas o del historial): se saca de la
      // biblioteca pero el archivo queda para que esas publicaciones sigan bien.
      db.prepare('UPDATE uploads SET in_library = 0 WHERE name = ?').run(img.name);
    } else {
      db.prepare('DELETE FROM uploads WHERE name = ?').run(img.name);
      await fs.promises.unlink(path.join(config.uploadsDir, img.name)).catch(() => {});
      await removeThumb(config.uploadsDir, img.name);
    }
    back(res, '/library', 'Imagen borrada de la biblioteca.');
  });

  const canEdit = (user, post) => post.account_id === user.account_id && (user.role === 'admin' || post.created_by === user.id);

  const getPost = (id) =>
    db
      .prepare(
        `SELECT p.*, c.name AS channel_name, c.number_id, n.label AS number_label, n.account_id, u.username AS author
         FROM posts p JOIN channels c ON c.id = p.channel_id JOIN numbers n ON n.id = c.number_id
         LEFT JOIN users u ON u.id = p.created_by WHERE p.id = ?`
      )
      .get(id);

  app.get('/posts', requireLogin, (req, res) => {
    // "all" era una pestaña que juntaba Próximas e Historial; los links viejos van a Historial.
    const view = req.query.view === 'history' || req.query.view === 'all' ? 'history' : 'upcoming';
    const q = String(req.query.q || '').trim();
    const where = ['n.account_id = ?'];
    const args = [req.user.account_id];
    if (view === 'upcoming') where.push("p.status IN ('scheduled', 'sending')");
    if (view === 'history') where.push("p.status IN ('sent', 'failed', 'cancelled')");
    if (req.user.role !== 'admin') {
      where.push('p.created_by = ?');
      args.push(req.user.id);
    } else if (req.query.author) {
      where.push('p.created_by = ?');
      args.push(Number(req.query.author));
    }
    if (req.query.channel) {
      where.push('p.channel_id = ?');
      args.push(Number(req.query.channel));
    }
    if (q) {
      where.push("(p.text LIKE ? OR COALESCE(p.image_caption, '') LIKE ?)");
      args.push(`%${q}%`, `%${q}%`);
    }
    // Franja de calendario: 7 días desde hoy (las flechas mueven de a 7), con el conteo de publicaciones por día.
    const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(req.query.day || ''));
    const selectedDay = dayMatch ? new Date(Number(dayMatch[1]), Number(dayMatch[2]) - 1, Number(dayMatch[3])) : null;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    let week = Number.parseInt(req.query.week, 10);
    if (!Number.isInteger(week) || Math.abs(week) > 104) {
      week = selectedDay ? Math.floor(Math.round((selectedDay - today) / 86400000) / 7) : 0;
    }
    const weekStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() + week * 7);
    const weekEnd = new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + 7);
    const timeCol = view === 'upcoming' ? 'p.scheduled_at' : 'COALESCE(p.sent_at, p.scheduled_at)';
    // Lo que vale para la lista y para el calendario (cuenta, persona, canal, texto), sin estado ni día.
    const baseWhere = [...where.filter((w) => !w.startsWith('p.status')).slice()];
    const baseArgs = [...args];
    if (selectedDay) {
      const next = new Date(selectedDay.getFullYear(), selectedDay.getMonth(), selectedDay.getDate() + 1);
      where.push(`${timeCol} >= ? AND ${timeCol} < ?`);
      args.push(selectedDay.getTime(), next.getTime());
    }
    const calTimes = db
      .prepare(
        `SELECT COALESCE(p.sent_at, p.scheduled_at) AS t FROM posts p JOIN channels c ON c.id = p.channel_id JOIN numbers n ON n.id = c.number_id
         WHERE ${baseWhere.join(' AND ')} AND p.status != 'cancelled'
           AND COALESCE(p.sent_at, p.scheduled_at) >= ? AND COALESCE(p.sent_at, p.scheduled_at) < ?`
      )
      .all(...baseArgs, weekStart.getTime(), weekEnd.getTime());
    const calendar = {
      week,
      label: `${calFmt.format(weekStart)} – ${calFmt.format(new Date(weekEnd.getTime() - 1))}`,
      days: Array.from({ length: 7 }, (_, i) => {
        const d = new Date(weekStart.getFullYear(), weekStart.getMonth(), weekStart.getDate() + i);
        const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
        return {
          key: toDateInput(d.getTime()),
          name: WEEKDAYS[(d.getDay() + 6) % 7],
          num: d.getDate(),
          past: d < today,
          today: d.getTime() === today.getTime(),
          selected: selectedDay !== null && d.getTime() === selectedDay.getTime(),
          count: calTimes.filter((r) => r.t >= d.getTime() && r.t < next.getTime()).length,
        };
      }),
      selected: selectedDay ? dayFmt.format(selectedDay) : null,
      selectedKey: selectedDay ? toDateInput(selectedDay.getTime()) : '',
    };

    const order = view === 'upcoming' ? 'p.scheduled_at ASC' : 'COALESCE(p.sent_at, p.scheduled_at) DESC';
    const posts = db
      .prepare(
        `SELECT p.*, c.name AS channel_name, n.label AS number_label, u.username AS author
         FROM posts p JOIN channels c ON c.id = p.channel_id JOIN numbers n ON n.id = c.number_id
         LEFT JOIN users u ON u.id = p.created_by
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${order} LIMIT 300`
      )
      .all(...args)
      .map((p) => ({
        ...p,
        poll_values: p.poll_options ? JSON.parse(p.poll_options) : [],
        // Las imágenes no van al backup: si una programada perdió la suya, se avisa antes de la hora.
        image_missing: ['scheduled', 'sending'].includes(p.status) && imageMissing(p, config.uploadsDir),
      }));

    const failedCount = db
      .prepare(
        `SELECT COUNT(*) AS n FROM posts p JOIN channels c ON c.id = p.channel_id JOIN numbers n ON n.id = c.number_id
         WHERE p.status = 'failed' AND n.account_id = ? ${req.user.role === 'admin' ? '' : 'AND p.created_by = ?'}`
      )
      .get(req.user.account_id, ...(req.user.role === 'admin' ? [] : [req.user.id])).n;

    // Programadas (de toda la vista, no solo las filtradas) cuya imagen ya no está en el servidor.
    const missingImageCount = db
      .prepare(
        `SELECT p.image_path FROM posts p JOIN channels c ON c.id = p.channel_id JOIN numbers n ON n.id = c.number_id
         WHERE p.status = 'scheduled' AND p.image_path IS NOT NULL AND n.account_id = ? ${req.user.role === 'admin' ? '' : 'AND p.created_by = ?'}`
      )
      .all(req.user.account_id, ...(req.user.role === 'admin' ? [] : [req.user.id]))
      .filter((p) => imageMissing(p, config.uploadsDir)).length;

    res.render('posts', {
      view,
      q,
      posts,
      failedCount,
      missingImageCount,
      channels: channelOptions(req.user),
      authors: req.user.role === 'admin' ? db.prepare('SELECT id, username FROM users WHERE account_id = ? ORDER BY username').all(req.user.account_id) : [],
      filters: { author: req.query.author || '', channel: req.query.channel || '' },
      calendar,
      canEdit: (p) => canEdit(req.user, p),
    });
  });

  const emptyPost = () => ({
    id: null, channel_id: '', type: 'text', text: '', image_path: null, image_caption: '', poll_values: ['', ''], poll_multi: 0,
    scheduled_at: null,
  });

  app.get('/posts/new', requireLogin, (req, res) => {
    let post = emptyPost();
    const from = req.query.from && getPost(Number(req.query.from));
    if (from && canEdit(req.user, from)) {
      // Duplicar: copia el contenido, pero el horario se elige de nuevo.
      post = { ...from, id: null, scheduled_at: null, poll_values: from.poll_options ? JSON.parse(from.poll_options) : ['', ''] };
    }
    // Desde la biblioteca: "Usar en una publicación" arranca con esa imagen.
    const img = !from && req.query.image && getImage(String(req.query.image), req.user.account_id);
    if (img) Object.assign(post, { type: 'image', image_path: img.name });
    res.render('post-form', { library: libraryImages(req.user.account_id), post, channels: channelOptions(req.user), error: null, duplicated: Boolean(from) });
  });

  function readPostForm(req, existing) {
    const b = req.body;
    const type = ['text', 'image', 'poll'].includes(b.type) ? b.type : 'text';
    const text = String(b.text || '').trim();
    const vis = visibleNumbers(req.user);
    const channel = db
      .prepare(`SELECT c.id FROM channels c JOIN numbers n ON n.id = c.number_id WHERE c.id = ? AND ${vis.sql}`)
      .get(Number(b.channel_id), ...vis.args);
    const when = b.scheduled_at ? new Date(b.scheduled_at).getTime() : NaN;
    const pollValues = String(b.poll_options || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    let imagePath = existing?.image_path || null;
    if (req.file) imagePath = req.file.filename;
    else if (b.library_image && getImage(String(b.library_image), req.user.account_id) && validUpload(String(b.library_image), req.user.account_id)) {
      imagePath = String(b.library_image);
    } else if (b.keep_image) imagePath = validUpload(String(b.keep_image), req.user.account_id) ? String(b.keep_image) : null;
    if (!req.file && !b.library_image && b.remove_image) imagePath = null;

    const post = {
      ...(existing || {}),
      channel_id: channel?.id || '',
      type,
      text,
      image_path: type === 'image' || type === 'poll' ? imagePath : null,
      image_caption: null,
      poll_options: type === 'poll' ? JSON.stringify(pollValues) : null,
      poll_values: pollValues.length ? pollValues : ['', ''],
      poll_multi: type === 'poll' && b.poll_multi && b.poll_kind !== 'quiz' ? 1 : 0,
      poll_correct: null,
      scheduled_at: Number.isNaN(when) ? null : when,
    };

    // La imagen guardada ya no está en el servidor (las imágenes no van al backup): hay que volver a subirla.
    // Se mira lo que se quería conservar (no lo que quedó), porque si el archivo falta keep_image se descarta.
    const kept = b.keep_image ? String(b.keep_image) : existing?.image_path;
    const lostImage =
      (type === 'image' || type === 'poll') && !req.file && imagePath !== String(b.library_image || '') && !b.remove_image &&
      UPLOAD_NAME.test(kept || '') && imageMissing({ image_path: kept }, config.uploadsDir);

    if (type === 'poll' && post.image_path) post.image_caption = String(b.image_caption || '').trim() || null;

    let error = null;
    if (!channel) error = 'Elegí un canal.';
    else if (Number.isNaN(when)) error = 'Elegí día y hora.';
    else if (b.action !== 'now' && when < Date.now() - 60000) {
      error = 'Ese horario ya pasó. Elegí uno nuevo o tocá "Publicar ahora".';
    }
    else if (type === 'text' && !text) error = 'Escribí el texto de la publicación.';
    else if (lostImage) error = MISSING_IMAGE_FORM_MSG;
    else if (type === 'image' && !post.image_path) error = 'Subí una imagen (JPG, PNG o WEBP, hasta 10 MB).';
    else if (type === 'poll' && !text) error = 'Escribí la pregunta de la encuesta.';
    else if (type === 'poll' && (pollValues.length < 2 || pollValues.length > 12)) {
      error = 'La encuesta necesita entre 2 y 12 opciones, una por renglón.';
    } else if (type === 'poll' && new Set(pollValues).size !== pollValues.length) {
      error = 'Las opciones de la encuesta no pueden repetirse.';
    }
    if (type === 'poll' && b.poll_kind === 'quiz') {
      const correct = pollValues.indexOf(String(b.poll_correct || '').trim());
      if (correct >= 0) post.poll_correct = correct;
      else if (!error) error = 'Elegí cuál es la respuesta correcta del cuestionario.';
    }
    return { post, error };
  }

  const publishNow = (b) => b.action === 'now';

  // Limpia los datos ocultos de la imagen recién subida (ubicación, celular, etc.).
  const cleanUpload = async (req, res, next) => {
    if (!req.file) return next();
    try {
      await stripImageMetadata(req.file.path, req.file.mimetype);
    } catch {
      await fs.promises.unlink(req.file.path).catch(() => {});
      req.file = null;
      return back(res, req.params.id ? `/posts/${Number(req.params.id)}/edit` : '/posts/new', 'No se pudo leer la imagen. Probá con otro archivo.', true);
    }
    if (!fitsInStorage(db, config.uploadsDir, req.user.account_id, fileSize(req.file))) {
      await fs.promises.unlink(req.file.path).catch(() => {});
      req.file = null;
      return back(res, req.params.id ? `/posts/${Number(req.params.id)}/edit` : '/posts/new', `${storageFullMsg(req.user.account_id)} También podés elegir una imagen que ya esté en la Biblioteca.`, true);
    }
    try {
      saveUpload(req, req.file);
      await makeThumb(config.uploadsDir, req.file.filename).catch(() => {});
      next();
    } catch {
      await fs.promises.unlink(req.file.path).catch(() => {});
      req.file = null;
      back(res, req.params.id ? `/posts/${Number(req.params.id)}/edit` : '/posts/new', 'No se pudo leer la imagen. Probá con otro archivo.', true);
    }
  };

  app.post('/posts', requireLogin, upload.single('image'), cleanUpload, (req, res) => {
    if (publishNow(req.body)) req.body.scheduled_at = new Date().toISOString();
    const { post, error } = readPostForm(req);
    if (error) return res.status(400).render('post-form', { library: libraryImages(req.user.account_id), post, channels: channelOptions(req.user), error, duplicated: false });
    const now = Date.now();
    db.prepare(
      `INSERT INTO posts (channel_id, type, text, image_path, image_caption, poll_options, poll_multi, poll_correct, scheduled_at, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?)`
    ).run(post.channel_id, post.type, post.text, post.image_path, post.image_caption, post.poll_options, post.poll_multi, post.poll_correct, post.scheduled_at, req.user.id, now, now);
    onPostsChanged();
    back(res, '/posts', publishNow(req.body) ? 'Publicación enviada a la cola. Sale en unos segundos.' : 'Publicación programada.');
  });

  const editable = (p) => ['scheduled', 'failed', 'cancelled'].includes(p.status);

  function loadOwnPost(req, res) {
    const post = getPost(Number(req.params.id));
    if (!post || !canEdit(req.user, post)) {
      res.status(404).render('error', { message: 'No se encontró la publicación.' });
      return null;
    }
    return post;
  }

  app.get('/posts/:id/edit', requireLogin, (req, res) => {
    const post = loadOwnPost(req, res);
    if (!post) return;
    if (!editable(post)) return back(res, '/posts?view=history', 'Esta publicación ya salió. Podés duplicarla.', true);
    post.poll_values = post.poll_options ? JSON.parse(post.poll_options) : ['', ''];
    const error = imageMissing(post, config.uploadsDir) ? MISSING_IMAGE_FORM_MSG : null;
    res.render('post-form', { library: libraryImages(req.user.account_id), post, channels: channelOptions(req.user), error, duplicated: false });
  });

  app.post('/posts/:id', requireLogin, upload.single('image'), cleanUpload, (req, res) => {
    const existing = loadOwnPost(req, res);
    if (!existing) return;
    if (!editable(existing)) return back(res, '/posts', 'Esta publicación ya salió y no se puede editar.', true);
    if (publishNow(req.body)) req.body.scheduled_at = new Date().toISOString();
    const { post, error } = readPostForm(req, existing);
    if (error) return res.status(400).render('post-form', { library: libraryImages(req.user.account_id), post, channels: channelOptions(req.user), error, duplicated: false });
    const r = db.prepare(
      `UPDATE posts SET channel_id = ?, type = ?, text = ?, image_path = ?, image_caption = ?, poll_options = ?, poll_multi = ?, poll_correct = ?,
       scheduled_at = ?, status = 'scheduled', error = NULL, updated_at = ? WHERE id = ? AND status IN ('scheduled', 'failed', 'cancelled')`
    ).run(post.channel_id, post.type, post.text, post.image_path, post.image_caption, post.poll_options, post.poll_multi, post.poll_correct, post.scheduled_at, Date.now(), existing.id);
    if (r.changes === 0) return back(res, '/posts', 'No se guardó: la publicación se empezó a enviar recién.', true);
    onPostsChanged();
    back(res, '/posts', 'Cambios guardados.');
  });

  app.post('/posts/:id/cancel', requireLogin, (req, res) => {
    const post = loadOwnPost(req, res);
    if (!post) return;
    const r = db.prepare("UPDATE posts SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'scheduled'").run(Date.now(), post.id);
    if (r.changes === 0) return back(res, '/posts', 'Ya no se puede cancelar: se está enviando o ya salió.', true);
    back(res, '/posts', 'Publicación cancelada.');
  });

  app.post('/posts/:id/delete', requireLogin, (req, res) => {
    const post = loadOwnPost(req, res);
    if (!post) return;
    if (post.status === 'sending') return back(res, '/posts', 'Se está enviando en este momento.', true);
    db.prepare('DELETE FROM posts WHERE id = ?').run(post.id);
    back(res, req.get('referer')?.includes('history') ? '/posts?view=history' : '/posts', 'Publicación borrada.');
  });

  // ---------- Números y canales ----------
  // Cada usuario vincula hasta N números a su nombre (N lo fija el plan del
  // cliente) y ve solo los suyos. El admin ve y maneja todos los de la cuenta,
  // y puede dejarlos "de toda la cuenta" para que los use todo el equipo.

  // El único sin tope de números es el superadministrador. Todos los demás,
  // incluidos los usuarios de la cuenta principal, tienen el de su cuenta (2 si no se fijó otro).
  const numberLimit = (userId) => {
    const u = db.prepare('SELECT u.superadmin, a.numbers_per_user FROM users u JOIN accounts a ON a.id = u.account_id WHERE u.id = ?').get(userId);
    if (!u || u.superadmin) return null;
    return u.numbers_per_user ?? DEFAULT_NUMBERS_PER_USER;
  };
  // Los números "de toda la cuenta" los carga un admin, así que cuentan en su tope.
  const ownedCount = (userId) => {
    const u = db.prepare('SELECT role, account_id FROM users WHERE id = ?').get(userId);
    const own = db.prepare('SELECT COUNT(*) AS n FROM numbers WHERE owner_id = ?').get(userId).n;
    const shared = u?.role === 'admin' ? db.prepare('SELECT COUNT(*) AS n FROM numbers WHERE account_id = ? AND owner_id IS NULL').get(u.account_id).n : 0;
    return own + shared;
  };
  const limitMsg = (limit, who = 'Cada usuario') =>
    `${who} puede tener hasta ${limit} número${limit === 1 ? '' : 's'} a su nombre. Para sumar más, pedilo a quien te dio el acceso.`;

  // Un número que este usuario puede manejar: el admin, cualquiera de la cuenta;
  // los demás, solo los suyos.
  const getNumber = (id, user) =>
    db
      .prepare(`SELECT * FROM numbers WHERE id = ? AND account_id = ? ${user.role === 'admin' ? '' : 'AND owner_id = ?'}`)
      .get(Number(id), user.account_id, ...(user.role === 'admin' ? [] : [user.id]));

  app.get('/numbers', requireLogin, (req, res) => {
    const admin = req.user.role === 'admin';
    const rows = admin
      ? db.prepare('SELECT n.*, u.username AS owner FROM numbers n LEFT JOIN users u ON u.id = n.owner_id WHERE n.account_id = ? ORDER BY n.label').all(req.user.account_id)
      : db.prepare('SELECT n.*, u.username AS owner FROM numbers n LEFT JOIN users u ON u.id = n.owner_id WHERE n.owner_id = ? ORDER BY n.label').all(req.user.id);
    const numbers = rows.map((n) => ({
      ...n,
      status: wa.status(n.id),
      channels: db.prepare('SELECT * FROM channels WHERE number_id = ? ORDER BY name').all(n.id),
    }));
    const limit = numberLimit(req.user.id);
    const mine = ownedCount(req.user.id);
    const expired = isExpired(db.prepare('SELECT expires_at FROM accounts WHERE id = ?').get(req.user.account_id));
    res.render('numbers', {
      numbers,
      limit,
      mine,
      canAdd: limit === null || mine < limit,
      members: admin ? db.prepare('SELECT id, username FROM users WHERE account_id = ? ORDER BY username').all(req.user.account_id) : [],
      expired,
    });
  });

  app.post('/numbers', requireLogin, async (req, res) => {
    const label = String(req.body.label || '').trim();
    if (!label) return back(res, '/numbers', 'Poné un nombre para reconocer el número.', true);
    const limit = numberLimit(req.user.id);
    // El admin puede cargarlo para toda la cuenta (sin dueño) o a su nombre;
    // el resto, siempre a su nombre.
    const owner = req.user.role === 'admin' && req.body.owner !== 'me' ? null : req.user.id;
    if (limit !== null && ownedCount(req.user.id) >= limit) {
      return back(res, '/numbers', limitMsg(limit, 'Cada usuario') + (req.user.role === 'admin' ? ' Los de toda la cuenta también cuentan en tu tope.' : ''), true);
    }
    const r = db.prepare('INSERT INTO numbers (label, account_id, owner_id, created_at) VALUES (?, ?, ?, ?)').run(label, req.user.account_id, owner, Date.now());
    res.redirect(`/numbers/${r.lastInsertRowid}/link`);
  });

  app.post('/numbers/:id/owner', requireAdmin, (req, res) => {
    const number = getNumber(req.params.id, req.user);
    if (!number) return res.status(404).render('error', { message: 'No existe ese número.' });
    let owner = null;
    const full = (userId) => numberLimit(userId) !== null && ownedCount(userId) >= numberLimit(userId);
    if (req.body.owner && req.body.owner !== 'account') {
      const u = db.prepare('SELECT id, username, role FROM users WHERE id = ? AND account_id = ?').get(Number(req.body.owner), req.user.account_id);
      if (!u) return back(res, '/numbers', 'Elegí un usuario de tu cuenta.', true);
      // Si ya le contaba (es suyo, o es de toda la cuenta y él es admin), no cambia su tope.
      const alreadyCounted = u.id === number.owner_id || (u.role === 'admin' && number.owner_id === null);
      if (!alreadyCounted && full(u.id)) return back(res, '/numbers', `${u.username} ya tiene ${numberLimit(u.id)} número${numberLimit(u.id) === 1 ? '' : 's'}, su máximo.`, true);
      owner = u.id;
    } else if (number.owner_id !== null && number.owner_id !== req.user.id && full(req.user.id)) {
      return back(res, '/numbers', `Los números de toda la cuenta cuentan en tu tope y ya tenés ${numberLimit(req.user.id)}.`, true);
    }
    db.prepare('UPDATE numbers SET owner_id = ? WHERE id = ?').run(owner, number.id);
    back(res, '/numbers', owner === null ? `"${number.label}" ahora es de toda la cuenta.` : `"${number.label}" ahora es de un solo usuario.`);
  });

  // Mientras la cuenta está vencida no se vincula nada (los números quedan en pausa).
  const accountActive = (user) => user.superadmin || !isExpired(db.prepare('SELECT expires_at FROM accounts WHERE id = ?').get(user.account_id));

  app.get('/numbers/:id/link', requireLogin, async (req, res) => {
    const number = getNumber(req.params.id, req.user);
    if (!number) return res.status(404).render('error', { message: 'No existe ese número.' });
    if (!accountActive(req.user)) return back(res, '/numbers', 'La cuenta está vencida: los números quedan en pausa hasta que se renueve.', true);
    // Dos formas: QR (la de siempre) o código de 8 caracteres que se escribe en el celular.
    const mode = req.query.mode === 'code' ? 'code' : 'qr';
    if (mode === 'qr') await wa.startLink(number.id).catch((err) => console.error(err));
    const st = wa.status(number.id);
    res.render('link', { number, mode, pairPhone: mode === 'code' && !req.query.new && st.state !== 'unlinked' ? st.pairPhone || null : null });
  });

  app.post('/numbers/:id/pair', requireLogin, async (req, res) => {
    const number = getNumber(req.params.id, req.user);
    if (!number) return res.status(404).render('error', { message: 'No existe ese número.' });
    if (!accountActive(req.user)) return back(res, '/numbers', 'La cuenta está vencida: los números quedan en pausa hasta que se renueve.', true);
    try {
      await wa.startPairing(number.id, req.body.phone);
    } catch (err) {
      return back(res, `/numbers/${number.id}/link?mode=code`, err.message, true);
    }
    res.redirect(`/numbers/${number.id}/link?mode=code`);
  });

  app.get('/numbers/:id/status', requireLogin, (req, res) => {
    const number = getNumber(req.params.id, req.user);
    if (!number) return res.status(404).json({});
    res.json({ ...wa.status(number.id), phone: getNumber(number.id, req.user).phone });
  });

  app.post('/numbers/:id/logout', requireLogin, async (req, res) => {
    const number = getNumber(req.params.id, req.user);
    if (number) await wa.logout(number.id);
    back(res, '/numbers', 'Se desvinculó el número. Sus canales y publicaciones quedan guardados.');
  });

  app.post('/numbers/:id/delete', requireLogin, async (req, res) => {
    const number = getNumber(req.params.id, req.user);
    if (number) {
      await wa.logout(number.id);
      db.prepare('DELETE FROM numbers WHERE id = ?').run(number.id);
    }
    back(res, '/numbers', 'Número borrado.');
  });

  app.post('/numbers/:id/channels', requireLogin, async (req, res) => {
    const number = getNumber(req.params.id, req.user);
    if (!number) return res.status(404).render('error', { message: 'No existe ese número.' });
    try {
      const ch = await wa.resolveChannel(number.id, req.body.link);
      db.prepare(
        `INSERT INTO channels (number_id, jid, name, invite, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (number_id, jid) DO UPDATE SET name = excluded.name, invite = excluded.invite`
      ).run(number.id, ch.jid, ch.name, ch.invite, Date.now());
      back(res, '/numbers', `Canal "${ch.name}" agregado.`);
    } catch (err) {
      back(res, '/numbers', err.message, true);
    }
  });

  app.post('/channels/:id/delete', requireLogin, (req, res) => {
    const ch = db.prepare('SELECT number_id FROM channels WHERE id = ?').get(Number(req.params.id));
    if (ch && getNumber(ch.number_id, req.user)) db.prepare('DELETE FROM channels WHERE id = ?').run(Number(req.params.id));
    back(res, '/numbers', 'Canal quitado del panel (y sus publicaciones).');
  });

  // ---------- Usuarios (administrador) ----------

  app.get('/users', requireAdmin, (req, res) => {
    const users = db
      .prepare(
        `SELECT u.id, u.username, u.role, u.superadmin, u.totp_secret IS NOT NULL AS has2fa,
         (SELECT COUNT(*) FROM posts p WHERE p.created_by = u.id AND p.status = 'scheduled') AS pending
         FROM users u WHERE u.account_id = ? ORDER BY u.username`
      )
      .all(req.user.account_id);
    res.render('users', { users, seats: userSeats(db, req.user.account_id) });
  });

  app.post('/users', requireAdmin, (req, res) => {
    const { username, password } = req.body;
    // Solo el superadmin crea administradores. El admin de un cliente arma su
    // equipo de contenidos: así nadie ve ni maneja a alguien de su mismo nivel.
    if (req.body.role === 'admin' && !req.user.superadmin) {
      return back(res, '/users', 'Solo el superadministrador puede crear administradores.', true);
    }
    const role = req.body.role === 'admin' ? 'admin' : 'editor';
    if (!username || !password || password.length < 8) {
      return back(res, '/users', 'Completá todos los campos. La contraseña necesita al menos 8 caracteres.', true);
    }
    const seats = userSeats(db, req.user.account_id);
    if (seats.full) {
      return back(res, '/users', `Tu plan incluye ${seats.limit} usuario${seats.limit === 1 ? '' : 's'} y ya los usaste. Para sumar otro, pedí un usuario extra a quien te dio el acceso.`, true);
    }
    try {
      // Las subcuentas quedan en la misma cuenta y comparten su vencimiento.
      db.prepare('INSERT INTO users (username, name, password_hash, role, account_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        username.trim().toLowerCase(), username.trim().toLowerCase(), hashPassword(password), role, req.user.account_id, Date.now()
      );
    } catch {
      return back(res, '/users', 'Ya existe un usuario con ese nombre de usuario.', true);
    }
    back(res, '/users', 'Usuario creado.');
  });

  // Solo se tocan usuarios de la misma cuenta, y al superadministrador solo él mismo.
  app.param('userId', (req, res, next, id) => {
    if (!req.user) return next(); // requireAdmin lo manda a entrar
    const target = db.prepare('SELECT id, role, superadmin FROM users WHERE id = ? AND account_id = ?').get(Number(id), req.user?.account_id);
    // Nadie toca a alguien de su nivel o de arriba: a otro admin solo el superadmin.
    if (!target || (target.superadmin && target.id !== req.user.id) || (target.role === 'admin' && target.id !== req.user.id && !req.user.superadmin)) {
      return res.status(404).render('error', { message: 'No se encontró el usuario.' });
    }
    next();
  });

  app.post('/users/:userId/password', requireAdmin, (req, res) => {
    const password = String(req.body.password || '');
    if (password.length < 8) return back(res, '/users', 'La contraseña necesita al menos 8 caracteres.', true);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), Number(req.params.userId));
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(Number(req.params.userId));
    back(res, '/users', 'Contraseña cambiada.');
  });

  // Superadmin de respaldo: otro administrador de la cuenta principal. Se pide
  // la contraseña propia para que una sesión robada no pueda sumar superadmins.
  app.post('/users/:userId/superadmin', requireSuperadmin, (req, res) => {
    const id = Number(req.params.userId);
    const target = db.prepare('SELECT id, username, role, superadmin FROM users WHERE id = ?').get(id);
    const me = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!checkPassword(String(req.body.password || ''), me.password_hash)) return back(res, '/users', 'Tu contraseña no es correcta.', true);
    if (target.superadmin) return back(res, '/users', 'Ya es superadministrador.', true);
    if (target.role !== 'admin') return back(res, '/users', 'Primero hacelo administrador.', true);
    db.prepare('UPDATE users SET superadmin = 1 WHERE id = ?').run(id);
    back(res, '/users', `${target.username} ahora es superadministrador de respaldo. Pedile que active la verificación en dos pasos.`);
  });

  app.post('/users/:userId/reset-2fa', requireAdmin, (req, res) => {
    db.prepare('UPDATE users SET totp_secret = NULL WHERE id = ?').run(Number(req.params.userId));
    db.prepare('DELETE FROM backup_codes WHERE user_id = ?').run(Number(req.params.userId));
    back(res, '/users', 'Se quitó la verificación en dos pasos. La persona puede volver a activarla en "Mi cuenta".');
  });

  app.post('/users/:userId/role', requireAdmin, (req, res) => {
    const id = Number(req.params.userId);
    const role = req.body.role === 'admin' ? 'admin' : 'editor';
    if (id === req.user.id) return back(res, '/users', 'No podés cambiar tu propio rol.', true);
    if (!req.user.superadmin) return back(res, '/users', 'Solo el superadministrador puede cambiar roles.', true);
    db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
    back(res, '/users', role === 'admin' ? 'Ahora es administrador.' : 'Ahora es de contenidos.');
  });

  app.post('/users/:userId/delete', requireAdmin, (req, res) => {
    const id = Number(req.params.userId);
    if (id === req.user.id) return back(res, '/users', 'No podés borrar tu propio usuario.', true);
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    back(res, '/users', 'Usuario borrado. Sus publicaciones programadas siguen en pie.');
  });

  // ---------- Actividad (superadministrador) ----------

  app.get('/activity', requireSuperadmin, (req, res) => {
    const rows = db
      .prepare(
        `SELECT a.*, acc.name AS account_name FROM audit a
         LEFT JOIN users u ON u.id = a.user_id LEFT JOIN accounts acc ON acc.id = u.account_id
         ORDER BY a.id DESC LIMIT 300`
      )
      .all();
    res.render('activity', { rows });
  });

  // ---------- Mi plan (administrador del cliente) ----------
  // Ve su propio plan y a quién pedirle cambios; nunca a otros clientes.

  app.get('/plan', requireAdmin, (req, res) => {
    if (req.user.superadmin) return res.redirect('/clients');
    const acc = db.prepare('SELECT * FROM accounts WHERE id = ?').get(req.user.account_id);
    res.render('plan', {
      storage: storageInfo(db, config.uploadsDir, req.user.account_id),
      account: acc,
      plan: planSummary(acc),
      seats: userSeats(db, acc.id),
      daysLeft: acc.expires_at === null ? null : daysUntil(acc.expires_at),
      contact: contactInfo(getSetting(db, 'contact')),
    });
  });

  // ---------- Clientes (superadministrador) ----------
  // Cada cliente es una cuenta con su propio administrador, sus subcuentas,
  // números, canales y publicaciones. Al pasar la fecha de vencimiento nadie
  // de la cuenta puede entrar y sus publicaciones programadas no salen.

  // "2026-12-31" → último milisegundo de ese día en la zona horaria del panel.
  const endOfDay = (value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return NaN;
    const [y, m, d] = value.split('-').map(Number);
    return new Date(y, m - 1, d + 1).getTime() - 1;
  };
  const toDateInput = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const addDays = (ms, days) => {
    const d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days + 1).getTime() - 1;
  };

  // Plan base: el administrador del cliente más 2 usuarios. Cada extra se suma a mano.
  const DEFAULT_USER_LIMIT = 2;
  const DEFAULT_NUMBERS_PER_USER = 2;
  const readLimit = (v) => {
    if (v === '' || v === null || v === undefined) return NaN;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 && n <= 100 ? n : NaN;
  };

  // Precios en dólares, opcionales. "25", "25.5" o "25,5".
  const readMoney = (v) => {
    const t = String(v ?? '').trim().replace(',', '.');
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) && n >= 0 && n < 1e6 ? Math.round(n * 100) / 100 : NaN;
  };
  const readPlan = (b) => {
    const price = readMoney(b.plan_price);
    const extraPrice = readMoney(b.extra_user_price);
    if (Number.isNaN(price) || Number.isNaN(extraPrice)) return { error: 'Revisá los precios: tienen que ser números (por ejemplo 25 o 9,99).' };
    return { name: String(b.plan_name || '').trim().slice(0, 60) || null, price, extraPrice };
  };

  const getClient = (id) =>
    db
      .prepare('SELECT a.*, EXISTS (SELECT 1 FROM users u WHERE u.account_id = a.id AND u.superadmin = 1) AS own FROM accounts a WHERE a.id = ?')
      .get(Number(id));

  app.get('/clients', requireSuperadmin, (req, res) => {
    const now = Date.now();
    const clients = db
      .prepare(
        `SELECT a.*,
          EXISTS (SELECT 1 FROM users u WHERE u.account_id = a.id AND u.superadmin = 1) AS own,
          (SELECT group_concat(username, ', ') FROM users u WHERE u.account_id = a.id AND u.role = 'admin') AS admins,
          (SELECT COUNT(*) FROM users u WHERE u.account_id = a.id) AS user_count,
          MAX((SELECT COUNT(*) FROM users u WHERE u.account_id = a.id) - 1, 0) AS seats_used,
          (SELECT COUNT(*) FROM numbers n WHERE n.account_id = a.id) AS number_count,
          (SELECT COUNT(*) FROM posts p JOIN channels c ON c.id = p.channel_id JOIN numbers n ON n.id = c.number_id
             WHERE n.account_id = a.id AND p.status = 'scheduled') AS pending
         FROM accounts a ORDER BY own DESC, a.name`
      )
      .all()
      .map((c) => ({
        ...c,
        plan: planSummary(c),
        storage: storageInfo(db, config.uploadsDir, c.id),
        expired: isExpired(c, now),
        daysLeft: c.expires_at === null ? null : daysUntil(c.expires_at),
        expiresInput: c.expires_at === null ? '' : toDateInput(c.expires_at),
      }));
    // Lo que se factura por mes: clientes al día con precio cargado.
    const active = clients.filter((c) => !c.own && !c.expired);
    const billing = {
      total: Math.round(active.reduce((sum, c) => sum + (c.plan.total ?? 0), 0) * 100) / 100,
      active: active.length,
      expired: clients.filter((c) => !c.own && c.expired).length,
      soon: active.filter((c) => c.daysLeft !== null && c.daysLeft <= 7).length,
    };
    res.render('clients', { clients, billing, defaultExpiry: toDateInput(addDays(now, 30)), contact: contactInfo(getSetting(db, 'contact')) });
  });


  // Cómo te contactan los clientes para renovar o sumar usuarios (lo ven en "Mi plan").
  app.post('/clients/contact', requireSuperadmin, (req, res) => {
    const raw = String(req.body.contact || '').trim();
    const handle = telegramHandle(raw);
    if (raw && !handle) return back(res, '/clients', 'Poné tu usuario de Telegram, por ejemplo @tuusuario (de 5 a 32 letras, números o guion bajo).', true);
    setSetting(db, 'contact', handle || '');
    back(res, '/clients', handle ? `Contacto guardado: @${handle}. Tus clientes lo ven en "Mi plan".` : 'Contacto borrado.');
  });

  app.post('/clients', requireSuperadmin, (req, res) => {
    const name = String(req.body.name || '').trim();
    const username = String(req.body.username || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    // Sin fecha, la cuenta queda activa hasta que la desactives a mano.
    const expires = String(req.body.expires_at || '').trim() ? endOfDay(req.body.expires_at) : null;
    if (!name || !username || password.length < 8) {
      return back(res, '/clients', 'Completá nombre, usuario y contraseña (mínimo 8 caracteres).', true);
    }
    if (Number.isNaN(expires)) return back(res, '/clients', 'Elegí la fecha de vencimiento.', true);
    const limit = readLimit(req.body.user_limit ?? DEFAULT_USER_LIMIT);
    if (Number.isNaN(limit)) return back(res, '/clients', 'La cantidad de usuarios tiene que ser un número de 0 a 100.', true);
    const plan = readPlan(req.body);
    if (plan.error) return back(res, '/clients', plan.error, true);
    const perUser = readLimit(req.body.numbers_per_user ?? DEFAULT_NUMBERS_PER_USER);
    if (Number.isNaN(perUser)) return back(res, '/clients', 'Los números por usuario tienen que ser un número de 0 a 100.', true);
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
      return back(res, '/clients', 'Ya existe un usuario con ese nombre de usuario.', true);
    }
    db.exec('BEGIN');
    try {
      const acc = db
        .prepare(
          `INSERT INTO accounts (name, expires_at, notes, user_limit, plan_name, plan_price, plan_users, extra_user_price, numbers_per_user, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(name, expires, String(req.body.notes || '').trim(), limit, plan.name, plan.price, limit, plan.extraPrice, perUser, Date.now()).lastInsertRowid;
      db.prepare("INSERT INTO users (username, name, password_hash, role, account_id, created_at) VALUES (?, ?, ?, 'admin', ?, ?)").run(
        username, username, hashPassword(password), acc, Date.now()
      );
      const mb = Number(req.body.storage_mb);
      if (Number.isInteger(mb) && mb >= 1 && mb <= 100000) db.prepare('UPDATE accounts SET storage_mb = ? WHERE id = ?').run(mb, acc);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    back(res, '/clients', `Cliente "${name}" creado. Su administrador entra con el usuario ${username}.`);
  });

  app.post('/clients/:id/expiry', requireSuperadmin, async (req, res) => {
    const client = getClient(req.params.id);
    if (!client) return res.status(404).render('error', { message: 'No existe ese cliente.' });
    if (client.own) return back(res, '/clients', 'Tu propia cuenta no vence.', true);
    let expires;
    if (req.body.add_days) {
      // Se suma desde la fecha actual de vencimiento, o desde hoy si ya venció.
      expires = addDays(Math.max(client.expires_at ?? Date.now(), Date.now()), Number(req.body.add_days));
    } else if (req.body.action === 'block') {
      expires = Date.now() - 1;
    } else if (req.body.action === 'never' || req.body.action === 'activate') {
      expires = null;
    } else {
      expires = endOfDay(req.body.expires_at);
      if (Number.isNaN(expires)) return back(res, '/clients', 'Elegí una fecha válida.', true);
    }
    db.prepare('UPDATE accounts SET expires_at = ? WHERE id = ?').run(expires, client.id);
    // Pausa o reanuda sus números ya mismo, sin esperar al barrido de cada minuto.
    await syncConnections(db, wa).catch((err) => console.error('sync', err));
    // Las sesiones abiertas se cierran solas en el próximo clic (ver loadUser).
    const msg =
      expires === null ? `"${client.name}" está activa.`
      : expires < Date.now() ? `"${client.name}" quedó desactivada: nadie de la cuenta entra y sus números quedan en pausa.`
      : `"${client.name}" vence el ${fmtDay(expires)}.`;
    back(res, '/clients', msg);
  });

  app.post('/clients/:id/users', requireSuperadmin, (req, res) => {
    const client = getClient(req.params.id);
    if (!client) return res.status(404).render('error', { message: 'No existe ese cliente.' });
    if (client.own) return back(res, '/clients', 'Tu propia cuenta no tiene límite de usuarios.', true);
    const current = client.user_limit ?? DEFAULT_USER_LIMIT;
    const limit = req.body.step ? Math.max(0, current + (Number(req.body.step) > 0 ? 1 : -1)) : readLimit(req.body.user_limit);
    if (Number.isNaN(limit) || limit > 100) return back(res, '/clients', 'La cantidad de usuarios tiene que ser un número de 0 a 100.', true);
    db.prepare('UPDATE accounts SET user_limit = ? WHERE id = ?').run(limit, client.id);
    const { used } = userSeats(db, client.id);
    const extra = used > limit ? ` Ya tiene ${used}: no se borra ninguno, pero no puede crear más hasta bajar de ${limit}.` : '';
    back(res, '/clients', `"${client.name}" puede tener ${limit} usuario${limit === 1 ? '' : 's'} además de su administrador.${extra}`);
  });

  app.post('/clients/:id/rename', requireSuperadmin, (req, res) => {
    const client = getClient(req.params.id);
    const name = String(req.body.name || '').trim();
    if (!client || !name) return back(res, '/clients', 'Poné un nombre.', true);
    db.prepare('UPDATE accounts SET name = ?, notes = ? WHERE id = ?').run(name, String(req.body.notes || '').trim(), client.id);
    if (!client.own) {
      // Formulario simple: solo los límites. Los precios se arreglan por fuera.
      const limit = req.body.user_limit === undefined ? client.user_limit : readLimit(req.body.user_limit);
      const perUser = req.body.numbers_per_user === undefined ? client.numbers_per_user : readLimit(req.body.numbers_per_user);
      if (Number.isNaN(limit) || Number.isNaN(perUser)) return back(res, '/clients', 'Los límites tienen que ser números de 0 a 100.', true);
      db.prepare('UPDATE accounts SET user_limit = ?, numbers_per_user = ? WHERE id = ?').run(limit, perUser, client.id);
      if (req.body.storage_mb !== undefined) {
        const mb = Number(req.body.storage_mb);
        if (!Number.isInteger(mb) || mb < 1 || mb > 100000) return back(res, '/clients', 'El espacio para imágenes tiene que ser un número de MB (por ejemplo 200).', true);
        db.prepare('UPDATE accounts SET storage_mb = ? WHERE id = ?').run(mb, client.id);
      }
    } else if (req.body.numbers_per_user !== undefined) {
      // En tu cuenta principal solo se ajusta el tope de números de tu equipo (vos no tenés).
      const perUser = readLimit(req.body.numbers_per_user);
      if (Number.isNaN(perUser)) return back(res, '/clients', 'Los límites tienen que ser números de 0 a 100.', true);
      db.prepare('UPDATE accounts SET numbers_per_user = ? WHERE id = ?').run(perUser, client.id);
    }
    back(res, '/clients', 'Datos del cliente guardados.');
  });

  app.post('/clients/:id/delete', requireSuperadmin, async (req, res) => {
    const client = getClient(req.params.id);
    if (!client) return back(res, '/clients', 'No existe ese cliente.', true);
    if (client.own) return back(res, '/clients', 'No podés borrar tu propia cuenta.', true);
    if (String(req.body.confirm || '').trim() !== client.name) {
      return back(res, '/clients', 'Para borrar, escribí el nombre exacto del cliente.', true);
    }
    for (const n of db.prepare('SELECT id FROM numbers WHERE account_id = ?').all(client.id)) await wa.logout(n.id);
    const files = db.prepare('SELECT name FROM uploads WHERE account_id = ?').all(client.id);
    db.prepare('DELETE FROM accounts WHERE id = ?').run(client.id);
    for (const f of files) {
      fs.promises.unlink(path.join(config.uploadsDir, f.name)).catch(() => {});
      removeThumb(config.uploadsDir, f.name);
    }
    back(res, '/clients', `Cliente "${client.name}" borrado con sus usuarios, números y publicaciones.`);
  });

  app.use((req, res) => res.status(404).render('error', { message: 'Página no encontrada.' }));
  app.use((err, req, res, next) => {
    console.error(err);
    const message = err.code === 'LIMIT_FILE_SIZE' ? 'La imagen pesa más de 10 MB.' : 'Algo salió mal. Probá de nuevo.';
    res.status(500).render('error', { message });
  });

  return app;
}
