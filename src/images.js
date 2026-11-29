import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

/**
 * Las fotos de celular traen datos ocultos (EXIF): ubicación GPS, modelo del
 * teléfono, fecha y hora. WhatsApp publica las imágenes de canales tal cual se
 * suben, así que esos datos llegarían a los seguidores. Acá se reescribe la
 * imagen sin metadatos, aplicando antes la rotación para que no quede de costado.
 */
/**
 * Reconoce el formato por los primeros bytes del archivo, no por el nombre ni
 * por lo que dice el navegador. Solo se aceptan JPEG, PNG y WEBP: así un HEIC
 * o SVG renombrado a .jpg nunca llega a las librerías internas de sharp.
 */
export function detectImageType(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export async function stripImageMetadata(filePath, _mimetype) {
  const input = await fs.readFile(filePath);
  const type = detectImageType(input);
  if (!type) throw new Error('Formato de imagen no permitido');
  let img = sharp(input, { failOn: 'error' }).rotate();
  if (type === 'image/png') img = img.png();
  else if (type === 'image/webp') img = img.webp({ quality: 90 });
  else img = img.jpeg({ quality: 90, mozjpeg: true });
  const output = await img.toBuffer();
  await fs.writeFile(filePath, output);
}

/**
 * Miniaturas para la grilla de la Biblioteca y las listas: una copia chica en
 * WEBP dentro de <subidas>/thumbs. La imagen original (la que se publica) no se
 * toca. Ocupan muy poco (unos 20 KB), así que no cuentan en el cupo de la cuenta.
 */
export const THUMB_DIR = 'thumbs';
const THUMB_SIZE = 440;
const pending = new Map();

export const thumbPath = (uploadsDir, name) => path.join(uploadsDir, THUMB_DIR, `${path.parse(name).name}.webp`);

export function makeThumb(uploadsDir, name) {
  const out = thumbPath(uploadsDir, name);
  if (pending.has(out)) return pending.get(out);
  const job = (async () => {
    const input = await fs.readFile(path.join(uploadsDir, name));
    // Mismo control que al subir: solo JPEG, PNG o WEBP de verdad.
    if (!detectImageType(input)) throw new Error('Formato de imagen no permitido');
    await fs.mkdir(path.dirname(out), { recursive: true });
    const buf = await sharp(input, { failOn: 'error' })
      .rotate()
      .resize({ width: THUMB_SIZE, height: THUMB_SIZE, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 70 })
      .toBuffer();
    const tmp = `${out}.${process.pid}.tmp`;
    await fs.writeFile(tmp, buf);
    await fs.rename(tmp, out);
    return out;
  })().finally(() => pending.delete(out));
  pending.set(out, job);
  return job;
}

/** Devuelve la miniatura, creándola si todavía no existe (imágenes subidas antes). */
export async function ensureThumb(uploadsDir, name) {
  const out = thumbPath(uploadsDir, name);
  try {
    await fs.access(out);
    return out;
  } catch {
    return makeThumb(uploadsDir, name);
  }
}

export function removeThumb(uploadsDir, name) {
  return fs.rm(thumbPath(uploadsDir, name), { force: true }).catch(() => {});
}

/** Crea de a una las miniaturas que faltan, para no cargar el servidor al arrancar. */
export async function backfillThumbs(db, uploadsDir) {
  let made = 0;
  for (const { name } of db.prepare('SELECT name FROM uploads').all()) {
    try {
      await fs.access(thumbPath(uploadsDir, name));
    } catch {
      try {
        await makeThumb(uploadsDir, name);
        made++;
      } catch {}
    }
  }
  return made;
}
