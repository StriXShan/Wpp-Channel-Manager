import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { isExpired } from './db.js';

const SESSION_DAYS = 30;
const COOKIE = 'sid';

export function hashPassword(password) {
  return bcrypt.hashSync(password, 10);
}

export function checkPassword(password, hash) {
  return bcrypt.compareSync(password, hash);
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function createSession(db, res, userId, secure) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = Date.now() + SESSION_DAYS * 24 * 3600 * 1000;
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, expires);
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: SESSION_DAYS * 24 * 3600 * 1000,
  });
}

export function currentSession(req) {
  return parseCookies(req.headers.cookie)[COOKIE] || '';
}

export function destroySession(db, req, res) {
  const token = currentSession(req);
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.clearCookie(COOKIE);
}

/**
 * Carga req.user a partir de la cookie de sesión. Si la cuenta del cliente
 * venció, la sesión se cierra: nadie de esa cuenta puede entrar hasta que el
 * superadministrador extienda la fecha.
 */
export function loadUser(db) {
  return (req, res, next) => {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    req.user = null;
    if (token) {
      const row = db
        .prepare(
          `SELECT u.id, u.username, u.name, u.role, u.superadmin, u.account_id, u.totp_secret IS NOT NULL AS has2fa,
                  a.name AS account_name, a.expires_at AS account_expires_at
           FROM sessions s
           JOIN users u ON u.id = s.user_id
           JOIN accounts a ON a.id = u.account_id
           WHERE s.token = ? AND s.expires_at > ?`
        )
        .get(token, Date.now());
      if (row && !row.superadmin && isExpired({ expires_at: row.account_expires_at })) {
        db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
        req.accountExpired = true;
      } else if (row) {
        req.user = { ...row, superadmin: Boolean(row.superadmin) };
      }
    }
    res.locals.user = req.user;
    next();
  };
}

export function requireLogin(req, res, next) {
  if (!req.user) return res.redirect(req.accountExpired ? '/login?expired=1' : '/login');
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.user) return res.redirect(req.accountExpired ? '/login?expired=1' : '/login');
  if (req.user.role !== 'admin') return res.status(403).render('error', { message: 'Solo un administrador puede ver esta sección.' });
  next();
}

export function requireSuperadmin(req, res, next) {
  if (!req.user) return res.redirect('/login');
  if (!req.user.superadmin) return res.status(403).render('error', { message: 'Solo el superadministrador puede ver esta sección.' });
  next();
}
