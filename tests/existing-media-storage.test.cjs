const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createEngine } = require('../dist/engine/engine');

test('restarting Media Manager holds a replaced destination until the original directory returns', async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'generated-library-storage-')));
  const library = path.join(base, 'library');
  const offline = path.join(base, 'offline');
  await fs.mkdir(library);
  const options = { stateDirectory: path.join(base, 'state'), credentials: {available: () => false},
    roots: [{ id: 'movies', label: 'Movies', path: library }] };
  let engine = await createEngine(options);
  t.after(async () => { await engine.close(); await fs.rm(base, { recursive: true, force: true }); });
  const list = () => engine.execute('listExistingMedia', [{rootId: 'movies', relativePath: ''}]);
  assert.deepEqual((await list()).entries, []);
  await engine.close();
  await fs.rename(library, offline);
  await fs.mkdir(library);
  await fs.writeFile(path.join(library, 'wrong-volume.mkv'), 'generated');
  engine = await createEngine(options);
  await assert.rejects(list(), /destination changed/);
  await fs.rename(library, path.join(base, 'replacement'));
  await fs.rename(offline, library);
  assert.deepEqual((await list()).entries, []);
});
