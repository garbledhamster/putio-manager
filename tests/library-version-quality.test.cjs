const { test } = require('node:test');
const assert = require('node:assert/strict');
const { compareLibraryVersions, probeLibraryVideo, fingerprintLibraryVideo } = require(process.env.LIBRARY_VERSION_QUALITY_MODULE || '../dist/core/library-version-quality');
const track = { codec: 'aac', language: 'eng', channels: 2, forced: false, hearingImpaired: false, visualImpaired: false };
const profile = (width = 1920, height = 1080) => ({ width, height, durationSeconds: 5400, videoCodec: 'h264', pixelFormat: 'yuv420p', colorTransfer: 'bt709', audio: [{ ...track }], subtitles: [] });
const context = { sameEdition: true };
test('compares measured resolution and recognizes ordinary wide crops', () => {
  assert.deepEqual(compareLibraryVersions(profile(1920,800), profile(1280,720), context).outcome, 'existing');
  assert.equal(compareLibraryVersions(profile(1280,720), profile(1920,800), context).reason, 'higher-resolution');
  assert.equal(compareLibraryVersions(profile(), profile(), context).reason, 'quality-uncertain');
  assert.equal(compareLibraryVersions(profile(), profile(), {...context, identicalVideo:true}).reason, 'equivalent');
});
test('requires independent video proof for same-resolution audio improvement', () => {
  const existing = profile(), incoming = profile(); incoming.audio[0].channels = 6;
  assert.equal(compareLibraryVersions(existing,incoming,context).outcome, 'review');
  assert.equal(compareLibraryVersions(existing,incoming,{...context,identicalVideo:true}).reason, 'better-audio');
  assert.equal(compareLibraryVersions(incoming,existing,{...context,identicalVideo:true}).reason, 'worse-audio');
});
test('holds edition, runtime, accessibility, color, codec and suspected upscale tradeoffs', () => {
  const existing = profile(), incoming = profile(1280,720);
  assert.equal(compareLibraryVersions(existing,incoming).reason, 'edition-uncertain');
  assert.equal(compareLibraryVersions(existing,incoming,{...context,suspectedUpscale:true}).reason, 'suspected-upscale');
  assert.equal(compareLibraryVersions(existing,incoming,{...context,incompatiblePlayback:true}).reason, 'playback-incompatible');
  assert.equal(compareLibraryVersions(existing,{...incoming,durationSeconds:5000},context).reason, 'runtime-differs');
  assert.equal(compareLibraryVersions(existing,{...incoming,colorTransfer:'smpte2084'},context).reason, 'video-tradeoff');
  assert.equal(compareLibraryVersions(existing,{...incoming,videoCodec:'hevc'},context).reason, 'video-tradeoff');
  assert.equal(compareLibraryVersions(existing,{...incoming,subtitles:[{...track, hearingImpaired:true}]},context).reason, 'tracks-differ');
  assert.equal(compareLibraryVersions(undefined,incoming,context).reason, 'probe-unavailable');
});
test('rejects non-local inputs, missing programs and aborted probes safely', async () => {
  assert.equal(await probeLibraryVideo('https://example.invalid/video'), undefined);
  assert.equal(await fingerprintLibraryVideo('https://example.invalid/video'), undefined);
  assert.equal(await probeLibraryVideo(__filename, undefined, 'missing-ffprobe-unlikely'), undefined);
  const controller = new AbortController(); controller.abort();
  assert.equal(await fingerprintLibraryVideo(__filename, controller.signal), undefined);
});

test('original prefix rejects invalid status and lengths without reading response bodies', async () => {
  const { probeOriginalVideoPrefix } = require(process.env.LIBRARY_VERSION_QUALITY_MODULE || '../dist/core/library-version-quality');
  const os = require('node:os');
  let reads = 0, calls = 0;
  const body = { getReader() { reads++; throw Error('must not read'); }, cancel() { return Promise.resolve(); } };
  const response = (status, headers) => ({ status, headers: new Headers(headers), body, redirected: false, url: '' });
  const options = { filesize: 100, temporaryRoot: os.tmpdir(), transport: async () => { calls++; return response(200, {}); } };
  assert.equal(await probeOriginalVideoPrefix('https://example.com/original', options), undefined);
  assert.equal(reads, 0);
  options.transport = async () => response(206, {'content-range':'bytes 0-99/100','content-length':'200'});
  assert.equal(await probeOriginalVideoPrefix('https://example.com/original', options), undefined);
  assert.equal(reads, 0);
  options.filesize = Number.MAX_SAFE_INTEGER + 1;
  options.transport = async () => { calls++; throw Error('must not fetch'); };
  assert.equal(await probeOriginalVideoPrefix('https://example.com/original', options), undefined);
  assert.equal(calls, 1);
});

test('fast-start MP4 preflight uses a bounded original range with real probe', async t => {
  const ffmpeg = process.env.PUTIO_TEST_FFMPEG, ffprobe = process.env.PUTIO_TEST_FFPROBE;
  if (!ffmpeg || !ffprobe) return t.skip('native ffmpeg and ffprobe not configured');
  const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const { probeOriginalVideoPrefix } = require(process.env.LIBRARY_VERSION_QUALITY_MODULE || '../dist/core/library-version-quality');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'putio-video-test-'));
  try {
    const file = path.join(dir,'fixture.mp4');
    const generated = spawnSync(ffmpeg, ['-v','error','-f','lavfi','-i','testsrc2=size=320x240:rate=1','-f','lavfi','-i','sine=frequency=400','-t','2','-c:v','mpeg4','-c:a','aac','-movflags','+faststart',file]);
    assert.equal(generated.status, 0, generated.stderr?.toString());
    const raw = await fs.readFile(file), filesize = 3 * 1024 * 1024;
    const bytes = Buffer.alloc(2 * 1024 * 1024); raw.copy(bytes);
    let range;
    const transport = async (_url, init) => { range = init.headers.Range; return new Response(bytes, {status:206, headers:{'content-range':`bytes 0-${bytes.length-1}/${filesize}`, 'content-length':String(bytes.length)}}); };
    const found = await probeOriginalVideoPrefix('https://example.com/original', {transport,filesize,temporaryRoot:dir,executable:ffprobe});
    assert.equal(range, `bytes=0-${bytes.length-1}`);
    assert.equal(found?.width, 320);
    assert.equal(found?.audio.length, 1);
    const digest = await fingerprintLibraryVideo(file, undefined, ffmpeg);
    assert.match(digest || '', /^[0-9a-f]{64}$/);
    assert.equal(await fingerprintLibraryVideo(file, undefined, ffmpeg), digest);
    const bad = Buffer.from(bytes);
    const moovAt = bad.indexOf(Buffer.from('moov'));
    assert.ok(moovAt > 0);
    const trakAt = bad.indexOf(Buffer.from('trak'), moovAt);
    assert.ok(trakAt > 0);
    bad.write('junk', trakAt, 'ascii');
    const malformedTransport = async () => new Response(bad, {status:206, headers:{'content-range':`bytes 0-${bad.length-1}/${filesize}`}});
    assert.equal(await probeOriginalVideoPrefix('https://example.com/original', {transport:malformedTransport,filesize,temporaryRoot:dir,executable:ffprobe}), undefined);
    assert.deepEqual((await fs.readdir(dir)).sort(), ['fixture.mp4']);
  } finally { await fs.rm(dir, {recursive:true,force:true}); }
});
