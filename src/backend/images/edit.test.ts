import { expect, it } from 'vitest';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { expandedSize, linkedExpansion, outputCrop, planOutpaint } from '../../shared/outpaint';
import { compileEdit, finishOutpaint, editorMask, extractSelection, normalizeEditorImage, preserveOutside, transformImage } from './edit';
import { identityTransform, toImage, toRoot, type MaskStroke } from '../../shared/image-edit';

it('V10 compiles numbered selections, clean reference and expanded canvas in original pixels; blends only when aligned', async () => {
  const input = await sharp(await readFile('tests/fixtures/pm08-kettle.svg'))
    .png()
    .toBuffer();
  const local = {
    kind: 'local' as const,
    regions: [
      { x: 298, y: 100, width: 43, height: 31 },
      { x: 330, y: 210, width: 24, height: 93 }
    ]
  };
  const prompt = '将 1 号提钮改成橙色，2 号水位窗改成深绿色。';
  const edit = await compileEdit(input, local, 2, prompt);
  const raw = (bytes: Buffer) => sharp(bytes).removeAlpha().raw().toBuffer();
  expect(edit.images).toHaveLength(2);
  expect((await raw(edit.images[1])).equals(await raw(input))).toBe(true);
  expect(edit.images[0].equals(input)).toBe(false);
  const mask = await sharp(edit.mask!).greyscale().raw().toBuffer();
  expect(mask[105 * 640 + 308]).toBe(255);
  expect(mask[100 * 640 + 150]).toBe(0);
  const changed = await sharp(input).tint('#ba642e').png().toBuffer();
  const composite = await preserveOutside(input, changed, edit.mask!, true, 1);
  const [before, after, target] = await Promise.all([raw(input), raw(composite), raw(changed)]);
  function pixel(bytes: Buffer, x: number, y: number) {
    const i = (y * 640 + x) * 3;
    return [...bytes.subarray(i, i + 3)];
  }
  expect(pixel(after, 319, 115)).toEqual(pixel(target, 319, 115));
  expect(pixel(after, 180, 140)).toEqual(pixel(before, 180, 140));
  const extended = await compileEdit(
    input,
    { kind: 'extend', top: 0, left: 80, bottom: 0, right: 80 },
    1,
    '延展台面与投影'
  );
  const expanded = await raw(extended.images[0]);
  expect([...expanded.subarray(0, 3)]).toEqual([255, 255, 255]);
  expect(
    (
      await sharp(extended.images[0])
        .extract({ left: 80, top: 0, width: 640, height: 480 })
        .removeAlpha()
        .raw()
        .toBuffer()
    ).equals(before)
  ).toBe(true);
  await expect(preserveOutside(input, extended.images[0], edit.mask!, true)).rejects.toThrow();
  await expect(preserveOutside(input, changed, edit.mask!, false)).rejects.toThrow();
  await expect(compileEdit(input, local, 0, prompt)).rejects.toThrow();
  await expect(
    compileEdit(input, { kind: 'local', regions: [{ x: 630, y: 0, width: 30, height: 30 }] }, 1, prompt)
  ).rejects.toThrow();
  const directory = process.env.MORPHO_EDIT_PROBE_DIR;
  if (directory) {
    await mkdir(directory, { recursive: true });
    for (const [name, bytes] of Object.entries({
      original: input,
      guide: edit.images[0],
      mask: edit.mask!,
      expanded: extended.images[0],
      composite
    }))
      await writeFile(join(directory, name + '.png'), bytes);
  }
});

it('shares half-open pixel mapping across EXIF, crop, rotation, mirror, union, erasure and extraction', async () => {
  const width = 13, height = 9;
  const raw = Buffer.from(Array.from({ length: width * height * 3 }, (_, i) => (i * 19) % 256));
  const original = await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const encoded = await sharp(original).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const oriented = await normalizeEditorImage(encoded);
  expect(oriented.size).toEqual({ width: height, height: width });
  expect(await sharp(oriented.data).metadata()).not.toHaveProperty('orientation');
  const transform = { crop: { x: 2, y: 1, width: 9, height: 7 }, turn: 1, mirror: true };
  const root = { width, height };
  const strokes: MaskStroke[] = [
    { kind: 'rectangle', box: { x: 2, y: 1, width: 6, height: 5 } },
    { kind: 'lasso', points: [{ x: 7, y: 3 }, { x: 11, y: 4 }, { x: 10, y: 8 }, { x: 7, y: 8 }] },
    { kind: 'brush', radius: 1.5, points: [{ x: 3, y: 6 }, { x: 5, y: 6 }] },
    { kind: 'erase', radius: 1.1, points: [{ x: 4.5, y: 3.5 }] }
  ];
  const chosen = (await editorMask(root, transform, strokes))!;
  const mask = await sharp(chosen.mask).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
  const rootMask = await sharp(chosen.rootMask).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
  expect(mask.info).toMatchObject({ width: 7, height: 9, channels: 1 });
  expect(rootMask.info).toMatchObject({ width, height, channels: 1 });
  const check = (x: number, y: number, value: number) => {
    const p = toImage({ x: x + .5, y: y + .5 }, root, transform);
    expect(toRoot(p, root, transform)).toEqual({ x: x + .5, y: y + .5 });
    expect(mask.data[Math.floor(p.y) * mask.info.width + Math.floor(p.x)]).toBe(value);
    expect(rootMask.data[y * width + x]).toBe(value);
  };
  check(2, 1, 255); check(4, 3, 0); check(5, 6, 255); check(8, 6, 255); check(10, 1, 0);
  expect(rootMask.data[0]).toBe(0);
  const inverted = (await editorMask(root, transform, [...strokes, { kind: 'invert' }]))!;
  const inv = await sharp(inverted.mask).toColourspace('b-w').raw().toBuffer();
  expect([...inv]).toEqual([...mask.data].map(n => 255 - n));
  expect((await editorMask(root, identityTransform, [{ kind: 'invert' }]))?.full).toBe(true);
  expect(await editorMask(root, identityTransform, [{ kind: 'invert' }, { kind: 'invert' }])).toBeUndefined();
  const clean = await transformImage(original, transform);
  const bytes = await sharp(clean).raw().toBuffer();
  for (const [x, y] of [[2, 1], [10, 1], [2, 7], [10, 7]]) {
    const q = toImage({ x: x + .5, y: y + .5 }, root, transform);
    const dest = (Math.floor(q.y) * 7 + Math.floor(q.x)) * 3;
    const source = (y * width + x) * 3;
    expect(bytes.subarray(dest, dest + 3)).toEqual(raw.subarray(source, source + 3));
  }
  const extracted = await extractSelection(clean, chosen);
  const region = await sharp(extracted).raw().toBuffer({ resolveWithObject: true });
  expect(region.info.channels).toBe(4);
  expect(region.data.filter((_value, i) => i % 4 === 3)).toContain(0);
  const composed = await compileEdit(clean, { kind: 'editor', root, transform, selection: chosen, notes: [],
    expansion: { top: 1, left: 3, bottom: 2, right: 4 } }, 2);
  expect(await sharp(composed.images[0]).metadata()).toMatchObject({ width: 14, height: 12 });
  expect(composed.images[1]).toEqual(clean);
});

it('GR-05 links fixed edges and selects bounded work frames without changing a free target', async () => {
  const base = { width: 96, height: 64 };
  const right = { left: 0, right: 24, top: 0, bottom: 0 };
  const square = linkedExpansion(base, right, 1, 'right');
  expect(square).toEqual({ left: 0, right: 24, top: 28, bottom: 28 });
  expect(linkedExpansion(base, { ...square, right: 4 }, 1, 'right')).toEqual({ ...square, right: 4, top: 18, bottom: 18 });
  const frames = [{ ratio: '1:1', aspect: 1 }, { ratio: '16:9', aspect: 16/9 }];
  const { geometry, ratio } = planOutpaint(base, right, frames, '1:1', 'free');
  expect(ratio).toBe('16:9');
  expect(geometry).toMatchObject({ work: { width: 120, height: 68 }, target: { x: 0, y: 2, width: 120, height: 64 },
    source: { x: 0, y: 2, ...base } });
  expect(planOutpaint(base, { ...right, bottom: 24 }, frames, '1:1', 'free').ratio).toBe('1:1');
  expect(() => planOutpaint(base, right, [], 'auto', 'free')).toThrow('比例');
  expect(() => planOutpaint(base, { ...right, right: 16384 }, frames, '1:1', 'free')).toThrow('上限');
  expect(() => planOutpaint({ width: 6000, height: 6000 }, right, [frames[1]], '16:9', 'free')).toThrow('上限');
  const all = { left: 9, top: 6, right: 8, bottom: 2 };
  const tall = planOutpaint({ width: 64, height: 96 }, all, frames, '16:9', 'free');
  expect(tall.geometry.target).toEqual({ ...expandedSize({ width: 64, height: 96 }, all), x: 11, y: 0 });
  expect(tall.geometry.source).toEqual({ width: 64, height: 96, x: 20, y: 6 });
  const l4 = planOutpaint({ width: 640, height: 480 }, { left:128,right:128,top:12,bottom:12 }, frames, '16:9','fixed');
  expect(outputCrop(l4.geometry, {width:1376,height:768})).toEqual({left:6,top:0,width:1365,height:768});
  expect(() => outputCrop(l4.geometry, {width:768,height:1376})).toThrow('画幅');
  const rotated = await sharp({create:{width:136,height:240,channels:3,background:'yellow'}})
    .withMetadata({orientation:6}).jpeg().toBuffer();
  const final = await finishOutpaint(rotated, 'jpeg', geometry);
  expect(await sharp(final.bytes).metadata()).toMatchObject({width:240,height:128,format:'png'});
});
