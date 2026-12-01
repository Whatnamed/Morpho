import { expect, it } from 'vitest';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { compileEdit, preserveOutside } from './edit';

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
