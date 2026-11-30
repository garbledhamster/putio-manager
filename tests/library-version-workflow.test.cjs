const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { createEngine } = require(process.env.PUTIO_TEST_ENGINE_MODULE || '../dist/engine/engine');

const fixtureTools = () => {
  const directory = path.join(os.tmpdir(), 'putio-media-jellyfin-12-4', 'system', 'jellyfin');
  const probe = process.env.PUTIO_TEST_FFPROBE || process.env.PUTIO_FFPROBE_PATH;
  const encoder = process.env.PUTIO_TEST_FFMPEG || process.env.PUTIO_FFMPEG_PATH;
  const ext = process.platform === 'win32' ? '.exe' : '';
  return { ffmpeg: encoder || path.join(probe ? path.dirname(probe) : directory, `ffmpeg${ext}`), ffprobe: probe || path.join(encoder ? path.dirname(encoder) : directory, `ffprobe${ext}`) };
};
const json = value => Response.json(value);
const credentials = { available: () => false, encrypt: () => { throw Error('unexpected'); }, decrypt: () => { throw Error('unexpected'); } };
function run(program, args) {
  const result = spawnSync(program, args, { windowsHide: true, timeout: 30000 });
  assert.equal(result.status, 0, result.stderr?.toString());
}
async function awaitJob(engine, id, condition) {
  const deadline = Date.now() + 20000;
  for (;;) {
    const job = (await engine.getSnapshot()).jobs.find(item => item.id === id);
    if (job && condition(job)) return job;
    if (Date.now() > deadline) throw Error(`Timed out waiting for job: ${JSON.stringify(job)}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
async function context(t) {
  const tools = fixtureTools();
  try { await fs.access(tools.ffmpeg); await fs.access(tools.ffprobe); }
  catch { t.skip('native fixture ffmpeg and ffprobe are unavailable'); return; }
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'putio-quality-route-')));
  const library = path.join(base,'library'); await fs.mkdir(library);
  const staging = path.join(base,'staging'); await fs.mkdir(staging);
  const first = path.join(base,'first.mp4');
  run(tools.ffmpeg, ['-v','error','-f','lavfi','-i','color=c=blue:s=1920x1080:r=1', '-f','lavfi','-i','sine=frequency=400:sample_rate=44100', '-t','2', '-c:v','libx264','-preset','ultrafast','-threads','1','-pix_fmt','yuv420p','-color_primaries','bt709','-color_trc','bt709','-colorspace','bt709','-x264-params','colorprim=bt709:transfer=bt709:colormatrix=bt709', '-c:a','aac','-ac','1','-metadata:s:a:0','language=eng','-movflags','+faststart',first]);
  const low = path.join(base,'low.mp4');
  run(tools.ffmpeg, ['-v','error','-f','lavfi','-i','color=c=red:s=1280x720:r=1', '-f','lavfi','-i','sine=frequency=400:sample_rate=44100', '-t','2', '-c:v','libx264','-preset','ultrafast','-threads','1','-pix_fmt','yuv420p','-color_primaries','bt709','-color_trc','bt709','-colorspace','bt709','-x264-params','colorprim=bt709:transfer=bt709:colormatrix=bt709', '-c:a','aac','-ac','1','-metadata:s:a:0','language=eng','-movflags','+faststart',low]);
  const improved = path.join(base,'improved.mp4');
  run(tools.ffmpeg, ['-v','error','-i',first,'-f','lavfi','-i','sine=frequency=400:sample_rate=44100', '-t','2','-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','aac','-ac','2','-metadata:s:a:0','language=eng','-movflags','+faststart',improved]);
  const lowBytes = await fs.readFile(low);
  // A valid trailing MP4 free box makes this larger than the prefix cap without large media fixtures.
  const free = Buffer.alloc(3 * 1024 * 1024); free.writeUInt32BE(free.length); free.write('free',4);
  const payloads = { '1': await fs.readFile(first), '2': Buffer.concat([lowBytes,free]), '3': await fs.readFile(improved) };
  const files = Object.fromEntries(Object.entries(payloads).map(([id,bytes]) => [id,{id:Number(id),parent_id:0,name:`Harbor.Signal.2024.${id}.mp4`,size:bytes.length,file_type:'FILE'}]));
  const calls = [];
  const transport = async (input, init = {}) => {
    const url = new URL(input);
    if (url.hostname === 'api.themoviedb.org') return json({results:[{id:123,title:'Harbor Signal',release_date:'2024-01-01'}]});
    if (url.pathname === '/account/info') return json({status:'OK',info:{user_id:1}});
    if (url.pathname === '/files/list') return json({status:'OK',files:[files['1']]});
    const match = /^\/files\/(\d+)(\/url)?$/.exec(url.pathname);
    if (match) return match[2] ? json({status:'OK',url:`https://cdn.fixture.test/original/${match[1]}`}) : json({status:'OK',file:files[match[1]]});
    const original = /^\/original\/(\d+)$/.exec(url.pathname);
    if (original) {
      const bytes = payloads[original[1]], headers = new Headers(init.headers), range = headers.get('range');
      calls.push({id:original[1],range});
      if (range) {
        const found = /^bytes=0-(\d+)$/.exec(range);
        assert.ok(found, `unexpected range ${range}`);
        const end = Number(found[1]); assert.ok(end < bytes.length);
        return new Response(bytes.subarray(0,end+1), {status:206,headers:{'content-range':`bytes 0-${end}/${bytes.length}`,'content-length':String(end+1)}});
      }
      return new Response(bytes, {status:200,headers:{'content-length':String(bytes.length)}});
    }
    throw Error(`unexpected fixture request ${url.pathname}`);
  };
  const engineOptions = {stateDirectory:path.join(base,'state'),credentials,apiBase:'https://api.fixture.test/',token:'fixture',mediaProviders:{tmdbToken:'fixture'},transport,ffprobePath:tools.ffprobe,ffmpegPath:tools.ffmpeg,stagingDirectory:staging,roots:[{id:'root',label:'Root',path:library}]};
  let engine = await createEngine(engineOptions);
  t.after(async () => { await engine.close(); await fs.rm(base,{recursive:true,force:true}); });
  await engine.execute('selectDownloadRoot',['root']);
  await engine.execute('saveSettings',[{stagingMinimumFreeBytes:0}]);
  await engine.execute('addRule',[{folderId:'0',folderName:'Root',downloadDirectory:library,extensions:[],minSizeBytes:0,keepFolderStructure:false,media:{enabled:true,languages:[]}}]);
  await engine.execute('checkRules');
  const deadline = Date.now()+20000;
  let old;
  do { old = (await engine.getSnapshot()).jobs.find(j => j.fileId === '1'); if (old?.media?.status === 'ready') break; if (Date.now()>deadline) throw Error('initial media timeout: '+JSON.stringify(old)); await new Promise(resolve=>setTimeout(resolve,25)); } while (true);
  assert.equal(old.status,'completed');
  return {engine,old,calls,payloads,staging,restart:async () => { await engine.close(); engine = await createEngine(engineOptions); return engine; }};
}

test('normal engine request skips a proven 720p original using only a bounded range', async t => {
  const ctx = await context(t); if (!ctx) return;
  const { engine, old, calls, payloads } = ctx;
  const prior = await fs.readFile(old.destination);
  const {jobId} = await engine.execute('downloadFile',['2',{versionProtection:true,deleteAfterDownload:false}]);
  const job = await awaitJob(engine,jobId,j => j.libraryVersion?.state === 'kept-existing' || j.libraryVersion?.state === 'needs-review');
  assert.equal(job.libraryVersion.state,'kept-existing',JSON.stringify(job));
  assert.equal(job.bytesReceived,0);
  assert.deepEqual(calls.filter(c => c.id === '2'),[{id:'2',range:`bytes=0-${2*1024*1024-1}`}]);
  assert.ok(payloads['2'].length > 2*1024*1024);
  assert.deepEqual(await fs.readFile(old.destination),prior);
});

test('normal engine request installs a proven same-video audio upgrade and restores the predecessor', async t => {
  const ctx = await context(t); if (!ctx) return;
  const {engine,old,payloads} = ctx;
  const prior = crypto.createHash('sha256').update(await fs.readFile(old.destination)).digest('hex');
  const {jobId} = await engine.execute('downloadFile',['3',{versionProtection:true,deleteAfterDownload:false}]);
  const job = await awaitJob(engine,jobId,j => ['upgraded','needs-review'].includes(j.libraryVersion?.state));
  assert.equal(job.libraryVersion.state,'upgraded',JSON.stringify(job));
  assert.equal(job.libraryVersion.canRestore,true);
  assert.deepEqual(await fs.readFile(job.destination),payloads['3']);
  await engine.execute('reviewLibraryVersion', [jobId, 'restore']);
  const restored = (await engine.getSnapshot()).jobs.find(j => j.id === jobId);
  assert.equal(restored.libraryVersion.state,'restored');
  assert.equal(crypto.createHash('sha256').update(await fs.readFile(old.destination)).digest('hex'),prior);
});





test('authenticated Remote command uses the same original-quality preflight', async t => {
  const ctx = await context(t); if (!ctx) return;
  const {engine,old,calls} = ctx;
  const dist = process.env.PUTIO_TEST_ENGINE_MODULE ? path.dirname(path.dirname(process.env.PUTIO_TEST_ENGINE_MODULE)) : path.resolve(__dirname,'../dist');
  const {startRemoteServer} = require(path.join(dist,'server/server'));
  const {RemoteEngine} = require(path.join(dist,'remote/client'));
  const token = crypto.randomBytes(32).toString('base64url');
  const server = await startRemoteServer(engine,{host:'127.0.0.1',port:0,clientToken:token});
  const client = new RemoteEngine({url:`http://127.0.0.1:${server.address.port}`,token});
  try {
    const {jobId} = await client.execute('downloadFile',['2',{versionProtection:true,deleteAfterDownload:false}]);
    const job = await awaitJob(client,jobId,j => ['kept-existing','needs-review'].includes(j.libraryVersion?.state));
    assert.equal(job.libraryVersion.state,'kept-existing',JSON.stringify(job));
    assert.equal(job.bytesReceived,0);
    assert.deepEqual(calls.filter(c => c.id === '2'),[{id:'2',range:`bytes=0-${2*1024*1024-1}`}]);
    assert.ok((await fs.stat(old.destination)).isFile());
  } finally { await client.close(); await server.close(); }
});


test('authenticated Remote staged audio upgrade survives restart and restores video and subtitles', async t => {
  const ctx = await context(t); if (!ctx) return;
  const {old,staging,payloads} = ctx;
  let engine = ctx.engine;
  const dist = process.env.PUTIO_TEST_ENGINE_MODULE ? path.dirname(path.dirname(process.env.PUTIO_TEST_ENGINE_MODULE)) : path.resolve(__dirname,'../dist');
  const {startRemoteServer} = require(path.join(dist,'server/server'));
  const {RemoteEngine} = require(path.join(dist,'remote/client'));
  const token = crypto.randomBytes(32).toString('base64url');
  const nfo = old.destination.replace(/\.mp4$/i,'.nfo');
  const subtitle = old.destination.replace(/\.mp4$/i,'.en.srt');
  const nfoBefore = await fs.readFile(nfo);
  const original = await fs.readFile(old.destination);
  const subtitleText = '1\n00:00:00,000 --> 00:00:01,000\nFixture\n';
  await fs.writeFile(subtitle,subtitleText);
  let server, client;
  const connect = async () => {
    server = await startRemoteServer(engine,{host:'127.0.0.1',port:0,clientToken:token});
    client = new RemoteEngine({url:`http://127.0.0.1:${server.address.port}`,token});
  };
  const disconnect = async () => { await client?.close(); await server?.close(); client = server = undefined; };
  try {
    await connect();
    await client.execute('saveSettings',[{stageDownloads:true,stagingDirectory:staging,stagingMinimumFreeBytes:0}]);
    const {jobId} = await client.execute('downloadFile',['3',{versionProtection:true,deleteAfterDownload:false}]);
    const upgraded = await awaitJob(client,jobId,j => ['upgraded','needs-review'].includes(j.libraryVersion?.state));
    assert.equal(upgraded.libraryVersion.state,'upgraded',JSON.stringify(upgraded));
    assert.equal(upgraded.libraryVersion.canRestore,true);
    const saved = JSON.parse(await fs.readFile(path.join(path.dirname(staging),'state','engine.json'),'utf8'));
    assert.ok(saved.recovery[jobId].delivery, 'candidate used staged delivery');
    assert.ok(saved.recovery[jobId].delivery.root.startsWith(await fs.realpath(staging)));
    assert.deepEqual(await fs.readFile(upgraded.destination),payloads['3']);
    assert.deepEqual(await fs.readFile(nfo),nfoBefore);
    await assert.rejects(fs.stat(subtitle),{code:'ENOENT'});
    await disconnect();
    engine = await ctx.restart();
    await connect();
    const resumed = (await client.getSnapshot()).jobs.find(j => j.id === jobId);
    assert.equal(resumed?.libraryVersion?.state,'upgraded',JSON.stringify(resumed));
    assert.equal(resumed.libraryVersion.canRestore,true);
    await client.execute('reviewLibraryVersion', [jobId, 'restore']);
    const restored = (await client.getSnapshot()).jobs.find(j => j.id === jobId);
    assert.equal(restored.libraryVersion.state,'restored');
    assert.deepEqual(await fs.readFile(old.destination),original);
    assert.equal(await fs.readFile(subtitle,'utf8'),subtitleText);
    assert.deepEqual(await fs.readFile(nfo),nfoBefore);
  } finally { await disconnect(); }
});
