import fs from 'node:fs';
import path from 'node:path';

/** Mensaje cuando la imagen de una publicación ya no está en el servidor (las imágenes no van al backup). */
export const MISSING_IMAGE_MSG =
  'Falta la imagen de esta publicación en el servidor (se borró o se perdió). Volvé a subirla desde Reprogramar.';

/** true si la publicación lleva imagen y el archivo no está en la carpeta de subidas. */
export function imageMissing(post, uploadsDir) {
  return Boolean(post.image_path) && !fs.existsSync(path.join(uploadsDir, post.image_path));
}

/**
 * Arma los pasos de envío de una publicación. Casi siempre es uno solo; una
 * encuesta con imagen son dos seguidos: primero la imagen y abajo la encuesta.
 */
export function buildMessages(post, uploadsDir) {
  const img = (caption) => ({ kind: 'image', label: 'la imagen', filePath: path.join(uploadsDir, post.image_path), caption });
  if (post.type === 'text') return [{ kind: 'text', label: 'el texto', text: post.text }];
  if (post.type === 'image') return [img(post.text || undefined)];
  if (post.type === 'poll') {
    const values = JSON.parse(post.poll_options || '[]');
    const quiz = post.poll_correct !== null && post.poll_correct !== undefined;
    const steps = post.image_path ? [img(post.image_caption || undefined)] : [];
    steps.push({
      kind: 'poll',
      label: quiz ? 'el cuestionario' : 'la encuesta',
      name: post.text,
      values,
      multi: Boolean(post.poll_multi),
      correctIndex: quiz ? post.poll_correct : null,
    });
    return steps;
  }
  throw new Error(`Tipo de publicación desconocido: ${post.type}`);
}

/**
 * Se despierta justo en el horario de la próxima publicación (y además cada
 * tantos segundos como red de seguridad), envía las que ya vencieron de a una,
 * con una pausa entre envíos para no parecer un bot.
 */
export class Scheduler {
  constructor({ db, wa, uploadsDir, maxDelayMinutes = 15, gapMs = 4000, now = () => Date.now(), onFail = null, log = console.log }) {
    Object.assign(this, { db, wa, uploadsDir, maxDelayMinutes, gapMs, now, onFail, log });
    this.running = false;
    this.timer = null;
    this.intervalMs = 20000;
  }

  /** Arranca el ciclo. `intervalMs` es lo máximo que pasa entre dos revisiones. */
  start(intervalMs = this.intervalMs) {
    this.intervalMs = intervalMs;
    this.stopped = false;
    this.run();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  async run() {
    clearTimeout(this.timer);
    this.timer = null;
    try {
      await this.tick();
    } catch (err) {
      console.error('scheduler', err);
    }
    this.arm();
  }

  /** Programa la próxima revisión para el horario de la próxima publicación. */
  arm() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run(), this.nextDelay());
  }

  /**
   * Avisa que se creó o cambió una publicación: recalcula cuándo despertarse,
   * así una que vence antes de la próxima revisión sale a horario.
   */
  poke() {
    if (this.stopped || this.timer === null) return; // está enviando: al terminar se recalcula
    this.arm();
  }

  /**
   * Milisegundos hasta la próxima revisión: lo que falta para la próxima
   * publicación pendiente, con `intervalMs` como máximo. Las ya vencidas que no
   * pudieron salir (número desconectado) se reintentan cada `intervalMs`.
   */
  nextDelay() {
    const now = this.now();
    const next = this.db
      .prepare("SELECT MIN(scheduled_at) AS t FROM posts WHERE status = 'scheduled' AND scheduled_at > ?")
      .get(now).t;
    if (next === null || next === undefined) return this.intervalMs;
    // +5 ms para no despertarse un pelito antes del horario.
    return Math.max(0, Math.min(this.intervalMs, next - now + 5));
  }

  duePosts() {
    return this.db
      .prepare(
        `SELECT p.*, c.jid, c.number_id, a.expires_at AS account_expires_at FROM posts p
         JOIN channels c ON c.id = p.channel_id
         JOIN numbers n ON n.id = c.number_id
         LEFT JOIN accounts a ON a.id = n.account_id
         WHERE p.status = 'scheduled' AND p.scheduled_at <= ?
         ORDER BY p.scheduled_at, p.id`
      )
      .all(this.now());
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      let first = true;
      for (const post of this.duePosts()) {
        // Cuenta de cliente vencida: no se publica nada hasta que la renueven.
        if (post.account_expires_at !== null && post.account_expires_at !== undefined && post.account_expires_at < this.now()) {
          this.fail(post.id, 'La cuenta estaba vencida a la hora de publicar. Cuando se renueve, reprogramala.');
          continue;
        }
        const lateMs = this.now() - post.scheduled_at;
        if (!this.wa.isConnected(post.number_id)) {
          if (lateMs > this.maxDelayMinutes * 60000) {
            this.fail(post.id, 'El número estaba desconectado a la hora de publicar.');
          }
          continue; // se reintenta en la próxima vuelta
        }
        if (!first && this.gapMs) await new Promise((r) => setTimeout(r, this.gapMs));
        first = false;
        await this.sendOne(post);
      }
    } finally {
      this.running = false;
    }
  }

  async sendOne(post) {
    // Sin la imagen no se manda nada (ni la encuesta sola): se marca fallida con un motivo claro.
    if (imageMissing(post, this.uploadsDir)) {
      this.fail(post.id, MISSING_IMAGE_MSG);
      return;
    }
    // Se marca como "enviando" antes de mandar para no publicar dos veces.
    const claimed = this.db
      .prepare("UPDATE posts SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'scheduled'")
      .run(this.now(), post.id);
    if (claimed.changes === 0) return;
    const done = [];
    try {
      const steps = buildMessages(post, this.uploadsDir);
      for (const [i, step] of steps.entries()) {
        if (i > 0) await new Promise((r) => setTimeout(r, 1500));
        try {
          await this.wa.publish(post.number_id, post.jid, step);
        } catch (err) {
          err.step = step.label;
          throw err;
        }
        done.push(step.label);
      }
      const sentAt = this.now();
      this.db
        .prepare("UPDATE posts SET status = 'sent', sent_at = ?, error = NULL, updated_at = ? WHERE id = ?")
        .run(sentAt, sentAt, post.id);
      this.log(`Publicación ${post.id} enviada ${Math.round((sentAt - post.scheduled_at) / 1000)} s después del horario`);
    } catch (err) {
      const partial = done.length ? ` Ya se había publicado ${done.join(' y ')}: revisá el canal antes de reintentar.` : '';
      this.fail(post.id, `No se pudo publicar ${err.step || ''}: ${err.message}.${partial}`.replace(/\s+:/, ':'));
    }
  }

  fail(id, message) {
    this.db
      .prepare("UPDATE posts SET status = 'failed', error = ?, updated_at = ? WHERE id = ?")
      .run(message, this.now(), id);
    // Aviso a quien corresponde (admin de la cuenta o superadmin).
    if (this.onFail) Promise.resolve(this.onFail(id, message)).catch((err) => console.error('aviso de falla', err));
  }
}
