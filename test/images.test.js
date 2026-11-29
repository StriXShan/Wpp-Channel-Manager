import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { realImageType, stripImageMetadata } from '../src/images.js';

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

test('rechaza archivos que no son JPG, PNG ni WEBP aunque digan serlo', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'img-')), 'falsa.jpg');
  fs.writeFileSync(file, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
  await assert.rejects(stripImageMetadata(file, 'image/jpeg'), /no es una imagen/);
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#000' } }).png().toBuffer();
  const webp = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#000' } }).webp().toBuffer();
  assert.equal(realImageType(png), 'png');
  assert.equal(realImageType(webp), 'webp');
  assert.equal(realImageType(Buffer.from('GIF89a')), null);
});
