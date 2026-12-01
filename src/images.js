import fs from 'node:fs/promises';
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
