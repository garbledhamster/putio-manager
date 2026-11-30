const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { captureLibraryFile, verifyLibraryFile, findLibraryCopy } = require(path.join(process.env.PUTIO_TEST_DIST || '../dist', 'core/library-version-detection'));
const { planMedia } = require(path.join(process.env.PUTIO_TEST_DIST || '../dist', 'core/media-metadata'));
const file = (name, bytes = 'video') => ({ id: '1', parentId: '0', name, size: Buffer.byteLength(bytes), sha1: crypto.createHash('sha1').update(bytes).digest('hex'), isFolder: false, contentType: 'video/x-matroska' });
const movie = { kind: 'movie', title: 'Harbor', year: 2024, tmdbId: 42 };
async function fixture(t, identity = movie) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'putio-library-')));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const incoming = file('Harbor.2024.mkv');
  const canonicalPath = planMedia(root, incoming.name, identity).destination;
  await fs.mkdir(path.dirname(canonicalPath), {recursive:true});
  await fs.writeFile(canonicalPath, 'video');
  return { root, incoming, canonicalPath, mediaIdentity: identity };
}
test('recognizes an exact legacy copy and rechecks inode and contents', async t => {
  const input = await fixture(t);
  const found = await findLibraryCopy(input);
  assert.equal(found.exact, true);
  assert.equal(await verifyLibraryFile(found.copy), true);
  await fs.writeFile(input.canonicalPath, 'other');
  assert.equal(await verifyLibraryFile(found.copy), false);
});
test('weak checksums do not establish exact bytes; duplicates and editions need review', async t => {
  const input = await fixture(t);
  delete input.incoming.sha1; input.incoming.crc32 = '1234';
  assert.equal((await findLibraryCopy(input)).exact, false);
  await fs.writeFile(input.canonicalPath.replace(/\.mkv$/, ' - Extended.mkv'), 'video');
  assert.deepEqual(await findLibraryCopy(input), {review:true});
});
test('identity and episode boundaries constrain legacy search', async t => {
  const episode = {kind:'episode',title:'Harbor',year:2024,tmdbId:42,season:1,episode:2};
  const input = await fixture(t, episode);
  await fs.writeFile(path.join(path.dirname(input.canonicalPath), 'Harbor S01E03.mkv'), 'video');
  assert.equal((await findLibraryCopy(input)).exact, true);
  assert.deepEqual(await findLibraryCopy({...input, canonicalPath:path.join(input.root, 'wrong.mkv')}), {review:true});
  input.incoming.name = 'Harbor.S01E02-E03.mkv';
  assert.deepEqual(await findLibraryCopy(input), {review:true});
});
test('same source identity needs account, stable evidence and unchanged verified finalization', async t => {
  const input = await fixture(t); const proof = await captureLibraryFile(input.root,input.canonicalPath);
  input.incoming.sha1 = undefined; input.incoming.updatedAt = '2026-01-01'; input.incoming.crc32 = '12345678';
  const candidate = {root:input.root,path:input.canonicalPath,accountMatches:true,managedJobId:'job',identity:movie,
    source:{id:'1',kind:'file',expectedBytes:5,updatedAt:'2026-01-01',crc32:'12345678'},
    finalization:{phase:'published',verification:'verified',...proof}};
  const request = {root:input.root,incoming:input.incoming,mediaIdentity:movie,candidates:[candidate]};
  assert.equal((await findLibraryCopy(request)).exact, true);
  assert.equal((await findLibraryCopy({...request,candidates:[{...candidate,accountMatches:false}]})).exact, false);
  assert.deepEqual(await findLibraryCopy({...request,candidates:[{...candidate,finalization:{...candidate.finalization,sha256:'stale'}}]}), {review:true});
  assert.equal((await findLibraryCopy({...request,incoming:{...input.incoming,updatedAt:'invalid'},candidates:[{...candidate,source:{...candidate.source,updatedAt:'invalid'}}]})).exact, false);
  await fs.writeFile(input.canonicalPath, 'other');
  assert.deepEqual(await findLibraryCopy(request), {review:true});
});
test('rejects links and files outside root, and honors abort', async t => {
  const input = await fixture(t);
  await assert.rejects(captureLibraryFile(input.root,path.join(input.root,'..','outside')));
  const link = input.canonicalPath.replace(/\.mkv$/, ' - HD.mkv');
  try { await fs.symlink(input.canonicalPath, link, 'file'); } catch (e) { if (e.code === 'EPERM') return; throw e; }
  await assert.rejects(captureLibraryFile(input.root, link));
  assert.deepEqual(await findLibraryCopy(input), {review:true});
  const controller = new AbortController(); controller.abort();
  await assert.rejects(captureLibraryFile(input.root,input.canonicalPath,controller.signal));
});

test('legacy search requires a canonical movie or Jellyfin version, not trailers', async t => {
  const input = await fixture(t);
  const dir = path.dirname(input.canonicalPath);
  await fs.unlink(input.canonicalPath);
  await fs.writeFile(path.join(dir, 'Unrelated trailer.mkv'), 'video');
  await fs.writeFile(input.canonicalPath.replace(/\.mkv$/, ' - Trailer.mkv'), 'video');
  assert.equal(await findLibraryCopy(input), undefined);
  const version = input.canonicalPath.replace(/\.mkv$/, ' - 1080p.mkv');
  await fs.writeFile(version, 'video');
  const found = await findLibraryCopy(input);
  assert.equal(found.exact, true);
  assert.equal(found.copy.path, version);
  await fs.writeFile(version, 'edited');
  assert.equal((await findLibraryCopy(input)).exact, false);
});
test('an episode token on an unrelated filename cannot establish identity', async t => {
  const episode = {kind:'episode',title:'Harbor',year:2024,tmdbId:42,season:1,episode:2};
  const input = await fixture(t, episode);
  await fs.unlink(input.canonicalPath);
  await fs.writeFile(path.join(path.dirname(input.canonicalPath), 'Unrelated S01E02.mkv'), 'video');
  assert.equal(await findLibraryCopy(input), undefined);
});
