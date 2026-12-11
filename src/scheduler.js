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
 * Revisa cada tantos segundos si hay publicaciones cuyo horario ya llegó y las
 * envía de a una, con una pausa entre envíos para no parecer un bot.
 */
export class Scheduler {
  constructor({ db, wa, uploadsDir, maxDelayMinutes = 15, gapMs = 4000, now = () => Date.now(), onFail = null }) {
    Object.assign(this, { db, wa, uploadsDir, maxDelayMinutes, gapMs, now, onFail });
    this.running = false;
  }

  start(intervalMs) {
    this.timer = setInterval(() => this.tick().catch((err) => console.error('scheduler', err)), intervalMs);
    this.tick().catch((err) => console.error('scheduler', err));
  }

  stop() {
    clearInterval(this.timer);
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
      this.db
        .prepare("UPDATE posts SET status = 'sent', sent_at = ?, error = NULL, updated_at = ? WHERE id = ?")
        .run(this.now(), this.now(), post.id);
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
