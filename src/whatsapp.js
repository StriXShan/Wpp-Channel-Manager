import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, { Browsers, DisconnectReason, fetchLatestWaWebVersion, useMultiFileAuthState } from 'baileys';
import { sendNewsletterImage, sendNewsletterPoll, sendNewsletterText } from './newsletter.js';

const logger = pino({ level: process.env.WA_LOG_LEVEL || 'warn' });

// Mientras se espera el escaneo, WhatsApp renueva el QR varias veces.
// Pasado este tiempo sin escanear dejamos de pedir códigos nuevos.
const LINK_WINDOW_MS = 3 * 60 * 1000;

/**
 * Mantiene una conexión de WhatsApp (tipo WhatsApp Web) por cada número
 * vinculado. Cada número guarda su sesión en su propia carpeta, así que no hace
 * falta volver a escanear el QR después de reiniciar el servidor.
 */
export class WhatsAppManager {
  constructor({ sessionsDir, onPhone } = {}) {
    this.sessionsDir = sessionsDir;
    this.onPhone = onPhone || (() => {});
    this.entries = new Map();
  }

  dirFor(numberId) {
    return path.join(this.sessionsDir, String(numberId));
  }

  hasSession(numberId) {
    return fs.existsSync(path.join(this.dirFor(numberId), 'creds.json'));
  }

  /** Reconecta al arrancar todos los números que ya tienen una sesión guardada. */
  async restoreAll(numberIds) {
    for (const id of numberIds) {
      if (this.hasSession(id)) await this.connect(id).catch((err) => logger.error({ err, id }, 'restore failed'));
    }
  }

  status(numberId) {
    const e = this.entries.get(numberId);
    if (!e) return { state: this.hasSession(numberId) ? 'connecting' : 'unlinked' };
    return { state: e.state, qr: e.qr, code: e.pairCode || null, pairPhone: e.pairPhone || null, error: e.error };
  }

  isConnected(numberId) {
    return this.entries.get(numberId)?.state === 'open';
  }

  /** Empieza a vincular: genera el QR para escanear desde el celular. */
  async startLink(numberId) {
    const e = this.entries.get(numberId);
    if (e?.state === 'paused') return;
    if (e?.pairPhone && e.state !== 'open') {
      // Estaba vinculando con código y ahora quiere el QR: se corta esa conexión.
      const old = e.sock;
      e.sock = null;
      this.entries.delete(numberId);
      if (old) try { old.end(undefined); } catch {}
    } else if (e && (e.state === 'open' || e.state === 'qr' || e.state === 'connecting')) {
      return;
    }
    this.dropUnfinished(numberId);
    await this.connect(numberId, { linking: true });
  }

  /**
   * Vincula con código en vez de QR: WhatsApp da un código de 8 caracteres que
   * se escribe en el celular (Dispositivos vinculados > Vincular con el número
   * de teléfono). Devuelve el número normalizado; el código llega por status().
   */
  async startPairing(numberId, rawPhone) {
    const phone = normalizePhone(rawPhone);
    if (!phone) throw new Error('Escribí el número completo, con código de país (por ejemplo 54 9 11 2345 6789).');
    const e = this.entries.get(numberId);
    if (e?.state === 'paused') throw new Error('El número está en pausa.');
    if (e?.state === 'open') throw new Error('Este número ya está vinculado.');
    // Siempre con una conexión nueva: si estaba esperando el QR, se corta.
    if (e?.sock) {
      const old = e.sock;
      e.sock = null;
      try { old.end(undefined); } catch {}
    }
    this.entries.delete(numberId);
    this.dropUnfinished(numberId);
    await this.connect(numberId, { linking: true, pairPhone: phone });
    return phone;
  }

  async requestCode(entry, sock) {
    entry.requested = true;
    try {
      const code = await sock.requestPairingCode(entry.pairPhone);
      if (entry.sock !== sock) return;
      entry.pairCode = formatPairCode(code);
      entry.state = 'code';
      entry.qr = null;
    } catch (err) {
      logger.error({ err }, 'pairing code failed');
      if (entry.sock !== sock) return;
      entry.sock = null; // su "conexión cerrada" se ignora: no reintenta solo
      entry.state = 'unlinked';
      entry.pairCode = null;
      entry.error = 'WhatsApp no dio el código. Revisá el número y probá de nuevo.';
      try { sock.end(undefined); } catch {}
    }
  }

  /** Borra una sesión que quedó a medio vincular, para empezar limpio. */
  dropUnfinished(numberId) {
    const file = path.join(this.dirFor(numberId), 'creds.json');
    try {
      const creds = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isLinked(creds)) fs.rmSync(this.dirFor(numberId), { recursive: true, force: true });
    } catch {}
  }

  async connect(numberId, { linking = false, pairPhone } = {}) {
    const dir = this.dirFor(numberId);
    fs.mkdirSync(dir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(dir);

    const entry = this.entries.get(numberId) || {};
    entry.state = 'connecting';
    entry.qr = null;
    entry.error = null;
    if (linking) {
      entry.linkUntil = Date.now() + LINK_WINDOW_MS;
      entry.gotQr = false;
      entry.pairPhone = pairPhone;
      entry.pairCode = null;
    }
    entry.requested = false; // cada conexión nueva pide su propio código
    this.entries.set(numberId, entry);

    // WhatsApp rechaza (código 405) las versiones de WhatsApp Web viejas: se pide la actual en cada conexión.
    const { version } = await fetchLatestWaWebVersion({}).catch(() => ({}));
    const sock = makeWASocket({
      version,
      auth: state,
      logger,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });
    entry.sock = sock;

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (entry.sock !== sock) return; // conexión vieja ya reemplazada
      if (qr) {
        entry.gotQr = true;
        if (entry.pairPhone) {
          // Vinculación con código: el QR no se muestra; la primera vez se pide el código.
          if (!entry.requested) await this.requestCode(entry, sock);
        } else {
          entry.state = 'qr';
          entry.qr = await QRCode.toDataURL(qr, { margin: 1, width: 300 });
        }
      }
      if (connection === 'open') {
        entry.state = 'open';
        entry.qr = null;
        entry.linkUntil = null;
        entry.pairPhone = undefined;
        entry.pairCode = null;
        const phone = sock.user?.id?.split(':')[0]?.split('@')[0];
        if (phone) this.onPhone(numberId, phone);
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        entry.sock = null;
        entry.pairCode = null; // un código vale solo para la conexión que lo pidió
        logger.warn({ numberId, code, data: lastDisconnect?.error?.data }, 'whatsapp connection closed');
        if (code === DisconnectReason.loggedOut) {
          entry.state = 'unlinked';
          entry.qr = null;
          entry.error = 'La sesión se cerró desde el celular. Hay que volver a escanear el QR.';
          fs.rmSync(dir, { recursive: true, force: true });
          return;
        }
        // creds.registered queda en false en las sesiones vinculadas por QR, y creds.me ya existe
        // apenas se pide un código; creds.account solo aparece cuando la vinculación terminó.
        const linked = this.hasSession(numberId) && isLinked(state.creds);
        const stillLinking = entry.linkUntil && Date.now() < entry.linkUntil;
        if (linked || stillLinking || code === DisconnectReason.restartRequired) {
          entry.state = 'connecting';
          const delay = code === DisconnectReason.restartRequired ? 0 : 5000;
          setTimeout(() => !this.isPaused(numberId) && this.connect(numberId).catch((err) => logger.error({ err }, 'reconnect failed')), delay);
        } else {
          entry.state = 'unlinked';
          entry.qr = null;
          entry.pairCode = null;
          entry.error = entry.pairPhone && entry.gotQr
            ? 'No se puso el código a tiempo. Pedí otro.'
            : entry.gotQr
            ? 'No se escaneó el QR a tiempo. Probá de nuevo.'
            : 'No se pudo conectar con WhatsApp. Revisá que el servidor tenga internet.';
        }
      }
    });
  }

  /**
   * Pausa un número sin desvincularlo: corta la conexión pero guarda la sesión,
   * así al reanudar no hay que volver a escanear el QR. Se usa con las cuentas vencidas.
   */
  pause(numberId) {
    const e = this.entries.get(numberId);
    const sock = e?.sock;
    if (e) e.sock = null; // su aviso de "conexión cerrada" se ignora: no reconecta
    this.entries.set(numberId, { state: 'paused', qr: null, error: null, sock: null });
    if (sock) {
      try {
        sock.end(undefined);
      } catch {}
    }
  }

  isPaused(numberId) {
    return this.entries.get(numberId)?.state === 'paused';
  }

  /** Vuelve a conectar un número pausado (si tiene sesión guardada). */
  async resume(numberId) {
    if (!this.isPaused(numberId)) return;
    if (!this.hasSession(numberId)) {
      this.entries.set(numberId, { state: 'unlinked', qr: null, error: null, sock: null });
      return;
    }
    await this.connect(numberId);
  }

  /** Cierra la sesión en WhatsApp y borra los datos guardados de ese número. */
  async logout(numberId) {
    const e = this.entries.get(numberId);
    const sock = e?.sock;
    // Se suelta el socket antes de cerrarlo: así su aviso de "conexión cerrada"
    // se ignora y no intenta reconectar un número que se está desvinculando.
    if (e) e.sock = null;
    this.entries.delete(numberId);
    if (sock) {
      try {
        await sock.logout();
      } catch {
        sock.end(undefined);
      }
    }
    fs.rmSync(this.dirFor(numberId), { recursive: true, force: true });
  }

  socket(numberId) {
    const e = this.entries.get(numberId);
    if (!e || e.state !== 'open' || !e.sock) throw new Error('El número no está conectado.');
    return e.sock;
  }

  /**
   * Busca un canal por su link de invitación (https://whatsapp.com/channel/XXXX)
   * y devuelve su identificador interno y nombre.
   */
  async resolveChannel(numberId, link) {
    const code = parseChannelInvite(link);
    if (!code) throw new Error('El link no parece de un canal de WhatsApp.');
    const meta = await this.socket(numberId).newsletterMetadata('invite', code);
    if (!meta?.id) throw new Error('No se encontró el canal.');
    const role = String(meta.viewer_metadata?.role || '').toUpperCase();
    if (role && !['OWNER', 'ADMIN'].includes(role)) {
      throw new Error('Este número no es administrador del canal, así que no va a poder publicar.');
    }
    return {
      jid: meta.id,
      name: meta.thread_metadata?.name?.text || meta.thread_metadata?.name || meta.name || 'Canal sin nombre',
      invite: code,
    };
  }

  /** Publica un paso (texto, imagen o encuesta) en un canal y espera que WhatsApp lo confirme. */
  async publish(numberId, jid, step) {
    const sock = this.socket(numberId);
    if (step.kind === 'text') return sendNewsletterText(sock, jid, step.text);
    if (step.kind === 'image') return sendNewsletterImage(sock, jid, step.filePath, step.caption);
    if (step.kind === 'poll') return sendNewsletterPoll(sock, jid, step);
    throw new Error(`Paso desconocido: ${step.kind}`);
  }
}

/** La sesión terminó de vincularse (por QR o por código). */
export function isLinked(creds) {
  return !!creds?.account;
}

/** Deja solo los dígitos de un número con código de país (8 a 15 dígitos). */
export function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '').replace(/^00/, '');
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

/** "K7QM2XRB" → "K7QM-2XRB", como lo muestra WhatsApp. */
export function formatPairCode(code) {
  const c = String(code || '').toUpperCase();
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

export function parseChannelInvite(link) {
  const s = String(link || '').trim();
  const m = s.match(/whatsapp\.com\/channel\/([A-Za-z0-9]+)/);
  if (m) return m[1];
  return /^[A-Za-z0-9]{10,}$/.test(s) ? s : null;
}
