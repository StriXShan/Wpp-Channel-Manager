import fs from 'node:fs/promises';
import sharp from 'sharp';

/**
 * Las fotos de celular traen datos ocultos (EXIF): ubicación GPS, modelo del
 * teléfono, fecha y hora. WhatsApp publica las imágenes de canales tal cual se
 * suben, así que esos datos llegarían a los seguidores. Acá se reescribe la
 * imagen sin metadatos, aplicando antes la rotación para que no quede de costado.
 */
/**
 * Formato real según los primeros bytes (no según lo que dice el navegador).
 * Solo se aceptan JPG, PNG y WEBP: así sharp nunca abre otros formatos (HEIC,
 * SVG, TIFF…), que son los que tienen fallas de seguridad conocidas en la
 * versión de sharp que corre en el VPS.
 */
export function realImageType(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

export async function stripImageMetadata(filePath, mimetype) {
  const input = await fs.readFile(filePath);
  if (!realImageType(input)) throw new Error('El archivo no es una imagen JPG, PNG o WEBP.');
  let img = sharp(input).rotate();
  if (mimetype === 'image/png') img = img.png();
  else if (mimetype === 'image/webp') img = img.webp({ quality: 90 });
  else img = img.jpeg({ quality: 90, mozjpeg: true });
  const output = await img.toBuffer();
  await fs.writeFile(filePath, output);
}
