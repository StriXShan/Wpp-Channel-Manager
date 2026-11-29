import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { stripImageMetadata } from '../src/images.js';

test('borra la ubicación y demás datos EXIF de las fotos', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'img-')), 'foto.jpg');
  await sharp({ create: { width: 40, height: 20, channels: 3, background: '#3a7' } })
    .jpeg()
    .withMetadata({
      orientation: 6,
      exif: { IFD0: { Make: 'Telefono', Model: 'Modelo X' }, IFD3: { GPSLatitudeRef: 'S', GPSLatitude: '34/1 36/1 0/1' } },
    })
    .toFile(file);
  const before = await sharp(file).metadata();
  assert.ok(before.exif, 'la foto de prueba tiene EXIF');

  await stripImageMetadata(file, 'image/jpeg');
  const after = await sharp(file).metadata();
  assert.equal(after.exif, undefined);
  assert.equal(after.orientation, undefined);
  assert.deepEqual([after.width, after.height], [20, 40], 'aplica la rotación antes de borrar');
});

test('rechaza archivos que no son JPEG, PNG ni WEBP aunque digan .jpg', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-magic-'));
  const svg = path.join(dir, 'falso.jpg');
  fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
  await assert.rejects(stripImageMetadata(svg, 'image/jpeg'));
  const heic = path.join(dir, 'falso2.jpg');
  fs.writeFileSync(heic, Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(32)]));
  await assert.rejects(stripImageMetadata(heic, 'image/jpeg'));
  // Un PNG real con mimetype equivocado se acepta y sigue siendo PNG.
  const png = path.join(dir, 'ok.jpg');
  await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).png().toFile(png);
  await stripImageMetadata(png, 'image/jpeg');
  assert.equal((await sharp(png).metadata()).format, 'png');
});
