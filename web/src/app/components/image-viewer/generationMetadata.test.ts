import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { extractGenerationMetadata } from './generationMetadata';

const MIB = 1024 * 1024;

const chunk = (name: string, data: Buffer): Buffer => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(name, 4, 'latin1');
  return Buffer.concat([head, data, Buffer.alloc(4)]);
};
const png = (...chunks: Buffer[]) =>
  new Uint8Array(Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), ...chunks]));
const plain = (keyword: string, text: string) =>
  chunk('tEXt', Buffer.from(`${keyword}\0${text}`, 'latin1'));
const packed = (keyword: string, text: string) =>
  chunk('zTXt', Buffer.concat([Buffer.from(`${keyword}\0\0`, 'latin1'), deflateSync(text)]));
const international = (keyword: string, text: string) =>
  chunk(
    'iTXt',
    Buffer.concat([Buffer.from(`${keyword}\0\x01\0\0\0`, 'latin1'), deflateSync(text)])
  );
/** An Exif block whose directory holds the given descriptions. */
const descriptions = (...texts: string[]) => {
  const table = Buffer.alloc(10 + texts.length * 12);
  table.write('MM\0*', 0, 'latin1');
  table.writeUInt32BE(8, 4);
  table.writeUInt16BE(texts.length, 8);
  let end = table.length;
  texts.forEach((text, i) => {
    const at = 10 + i * 12;
    table.writeUInt16BE(0x010e, at);
    table.writeUInt16BE(2, at + 2);
    table.writeUInt32BE(text.length + 1, at + 4);
    table.writeUInt32BE(end, at + 8);
    end += text.length + 1;
  });
  return chunk('eXIf', Buffer.concat([table, Buffer.from(`${texts.join('\0')}\0`, 'latin1')]));
};
const read = async (...chunks: Buffer[]) => {
  const summary = await extractGenerationMetadata(png(...chunks));
  return summary && Object.fromEntries(summary.rows.map(({ label, value }) => [label, value]));
};

const PARAMETERS = 'a lighthouse at dusk\nNegative prompt: fog\nSteps: 20, Seed: 7';

test('texts are read from every kind of chunk', async () => {
  for (const make of [plain, packed, international]) {
    // eslint-disable-next-line no-await-in-loop
    const rows = await read(make('parameters', PARAMETERS));
    assert.equal(rows?.Prompt, 'a lighthouse at dusk', make.name);
    assert.equal(rows?.['Negative Prompt'], 'fog', make.name);
  }
});

test('a large workflow is read whole', async () => {
  const nodes = Array.from({ length: 30_000 }, (_, id) => ({ id, type: 'Größe', pos: [id, id] }));
  const workflow = JSON.stringify({ nodes });
  assert.ok(workflow.length > MIB);
  const rows = await read(international('workflow', workflow));
  assert.deepEqual(JSON.parse(rows?.Workflow ?? ''), { nodes });
});

test('text beyond the limit is left out, and what came before it stays', async () => {
  const long = 'a'.repeat(9 * MIB);
  for (const make of [plain, packed, international]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await read(make('parameters', long)), null, make.name);
    // eslint-disable-next-line no-await-in-loop
    const rows = await read(plain('parameters', PARAMETERS), make('workflow', long));
    assert.equal(rows?.Prompt, 'a lighthouse at dusk', make.name);
  }
  // The limit is one for all the texts of a picture.
  const half = 'a'.repeat(5 * MIB);
  assert.equal(await read(packed('other', half), packed('parameters', half)), null);
});

test('what is shown is in proportion to what is there', async () => {
  const deep = `${'['.repeat(1000)}${']'.repeat(1000)}`;
  const nested = await extractGenerationMetadata(
    png(packed('parameters', `Steps: 1${`, a: ${deep}`.repeat(100)}`))
  );
  const length = nested?.rows.reduce((sum, { value }) => sum + value.length, 0) ?? 0;
  assert.ok(length > 100_000 && length < 2 * MIB, `${length} letters`);

  const many = await extractGenerationMetadata(
    png(packed('parameters', `Steps: 1${', a: 1'.repeat(100_000)}, the last: one`))
  );
  const rows = many?.rows ?? [];
  assert.ok(rows.length > 0 && rows.length < 400, `${rows.length} rows`);
  assert.match(rows[rows.length - 1].value, /\nthe last: one$/);
});

test('values of a few levels have a line each', async () => {
  const rows = await read(plain('parameters', 'Steps: 1, Extra: {"a": [1, "b, {"]}'));
  assert.equal(rows?.Extra, '{\n  "a": [\n    1,\n    "b, {"\n  ]\n}');
});

test('reading a WebP ends, whatever size a part of it states', async () => {
  const bytes = new Uint8Array(40);
  bytes.set(Buffer.from('RIFF\0\0\0\0WEBPICCP', 'latin1'));
  new DataView(bytes.buffer).setUint32(16, 0xfffffff8, true);
  let reads = 0;
  const subarray = bytes.subarray.bind(bytes);
  bytes.subarray = (...range) => {
    reads += 1;
    if (reads > 100) throw new Error('Reads on and on');
    return subarray(...range);
  };
  assert.equal(await extractGenerationMetadata(bytes), null);
});

test('a directory of details counts each once', async () => {
  const rows = await read(descriptions('a lighthouse --ar 3:2', 'another --ar 3:2'));
  assert.match(JSON.stringify(rows), /lighthouse/);
  assert.doesNotMatch(JSON.stringify(rows), /another/);
});
