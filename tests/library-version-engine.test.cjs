const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const dist = process.env.PUTIO_TEST_DIST || '../dist';
const { createEngine } = require(path.join(dist, 'engine/engine'));
const { startRemoteServer } = require(path.join(dist, 'server/server'));
const { RemoteEngine } = require(path.join(dist, 'remote/client'));
const credentials = {available:()=>false,encrypt:()=>{throw Error('unexpected')},decrypt:()=>{throw Error('unexpected')}};
const week = 7 * 24 * 60 * 60 * 1000;
async function until(check) {
  const end = Date.now() + 7000;
  while (Date.now() < end) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw Error('Timed out waiting for engine state');
}
async function setup(t, remote = false) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'putio-version-engine-')));
  const target = path.join(dir, 'library'); await fs.mkdir(target);
  let now = new Date('2026-11-01T12:00:00.000Z');
  const bytes = 'synthetic video';
  const sha1 = crypto.createHash('sha1').update(bytes).digest('hex');
  const files = new Map([1,2].map(id => [String(id), {id,parent_id:0,name:'Fixture.2024.mkv',size:Buffer.byteLength(bytes),file_type:'FILE',sha1,is_shared:false,updated_at:'2026-10-01T12:00:00.000Z'}]));
  const calls = { blobs: [], deletes: [], deleteTokens: [] };
  let blockedGet, blockedList;
  function blockNextGet() {
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const resume = new Promise(resolve => { release = resolve; });
    blockedGet = {enter,resume};
    t.after(release);
    return {entered,release};
  }
  function blockNextList() {
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const resume = new Promise(resolve => { release = resolve; });
    blockedList = {enter,resume};
    t.after(release);
    return {entered,release};
  }
  const transport = async (input, init = {}) => {
    const u = new URL(input);
    if (u.pathname === '/account/info') return Response.json({status:'OK',info:{user_id:init.headers?.Authorization === 'Bearer switched-fixture' ? 67890 : 12345}});
    if (u.pathname === '/transfers/list') return Response.json({status:'OK',transfers:[]});
    if (u.pathname === '/files/list') {
      if (blockedList) { const gate = blockedList; blockedList = undefined; gate.enter(); await gate.resume; }
      return Response.json({status:'OK',files:[files.get('2')].filter(Boolean)});
    }
    if (u.pathname === '/files/delete') {
      const fileId = new URLSearchParams(init.body).get('file_ids');
      calls.deletes.push(fileId); calls.deleteTokens.push(init.headers?.Authorization); files.delete(fileId);
      return Response.json({status:'OK'});
    }
    const url = /^\/files\/(\d+)\/url$/.exec(u.pathname);
    if (url) return Response.json({status:'OK',url:`http://fixture.test/blob/${url[1]}`});
    const id = /^\/files\/(\d+)$/.exec(u.pathname);
    if (id) {
      if (id[1] === '2' && blockedGet) { const gate = blockedGet; blockedGet = undefined; gate.enter(); await gate.resume; }
      return files.has(id[1]) ? Response.json({status:'OK',file:files.get(id[1])}) : new Response('',{status:404});
    }
    const blob = /^\/blob\/(\d+)$/.exec(u.pathname);
    if (blob) { calls.blobs.push(blob[1]); return new Response(bytes); }
    throw Error(`Unexpected fixture request: ${u.pathname}`);
  };
  const options = {stateDirectory:path.join(dir,'state'),credentials,token:'fixture',apiBase:'http://fixture.test/',transport,roots:[{id:'root',label:'Root',path:target}],now:()=>now};
  const remoteToken = 'a'.repeat(43);
  let engine, server, client;
  async function connect() {
    engine = await createEngine(options);
    if (remote) {
      server = await startRemoteServer(engine,{host:'127.0.0.1',port:0,clientToken:remoteToken});
      client = new RemoteEngine({url:`http://127.0.0.1:${server.address.port}`,token:remoteToken});
    } else client = engine;
  }
  async function close() {
    if (remote && client) await client.close();
    if (server) await server.close();
    if (engine) await engine.close();
    engine = server = client = undefined;
  }
  t.after(async()=>{await close(); await fs.rm(dir,{recursive:true,force:true});});
  await connect(); await client.execute('selectDownloadRoot',['root']);
  async function job(jobId) {return (await client.getSnapshot()).jobs.find(item=>item.id === jobId);}
  async function firstAndDuplicate() {
    const first = await client.execute('downloadFile',['1',{versionProtection:true,deleteAfterDownload:false}]);
    await until(async()=> (await job(first.jobId))?.status === 'completed');
    assert.equal(await fs.readFile(path.join(target,'Fixture.2024.mkv'),'utf8'), bytes);
    const duplicate = await client.execute('downloadFile',['2',{versionProtection:true,deleteAfterDownload:true}]);
    const second = await job(duplicate.jobId);
    assert.equal(second.status,'skipped');
    assert.equal(second.libraryVersion.state,'already-downloaded');
    assert.equal(second.bytesReceived,0);
    assert.deepEqual(calls.blobs,['1']);
    assert.equal(second.libraryVersion.cleanup.state,'scheduled');
    return {first:first.jobId, duplicate:duplicate.jobId, due:second.libraryVersion.cleanup.dueAt};
  }
  return {target,calls,job,firstAndDuplicate,close,connect,blockNextGet,blockNextList, files, engine:()=>engine,client:()=>client,
    advance(ms){now = new Date(now.getTime()+ms);}};
}
for (const remote of [false,true]) test(`${remote ? 'Remote' : 'Local'} finds an unmanaged copy after restart with both lists empty`, async t => {
  const f = await setup(t, remote);
  const movies = path.join(f.target, 'Movies');
  await fs.mkdir(movies);
  await fs.writeFile(path.join(movies, 'Fixture (2024) - 1080p.mkv'), 'synthetic video');
  await f.close();
  await f.connect();
  assert.deepEqual((await f.client().getSnapshot()).jobs, []);
  assert.deepEqual(await f.client().execute('listTransfers'), []);

  const result = await f.client().execute('downloadFile', ['2', {versionProtection:true, deleteAfterDownload:false}]);
  assert.equal((await f.job(result.jobId))?.libraryVersion?.state, 'already-downloaded');
  assert.deepEqual(f.calls.blobs, []);
  assert.deepEqual(f.calls.deletes, []);
});
for (const remote of [false,true]) test(`${remote ? 'Remote' : 'Local'} reports an in-progress library check while the disk read is pending`, async t => {
  const f = await setup(t, remote);
  const movies = path.join(f.target, 'Movies');
  await fs.mkdir(movies);
  await fs.writeFile(path.join(movies, 'Fixture (2024) - 1080p.mkv'), 'synthetic video');
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const openDirectory = fs.opendir;
  fs.opendir = async (directory, options) => {
    if (directory === movies || directory === f.target) {
      entered.resolve(true);
      await gate.promise;
    }
    return openDirectory(directory, options);
  };
  const observed = [];
  const unsubscribe = f.client().subscribe(snapshot => observed.push(snapshot));
  let pending;
  try {
    await until(() => observed.length > 0);
    pending = f.client().execute('downloadFile', ['2', {versionProtection:true, deleteAfterDownload:false}]);
    const started = await Promise.race([entered.promise, pending.then(() => false)]);
    assert.equal(started, true, 'the command must open an on-disk library directory');
    await until(() => observed.some(snapshot => snapshot.libraryCheck?.phase === 'scanning'));
    const snapshot = await f.client().getSnapshot();
    assert.equal(snapshot.libraryCheck?.phase, 'scanning');
    assert.deepEqual(snapshot.jobs, []);
    assert.deepEqual(f.calls.blobs, []);
    assert.equal(JSON.stringify(snapshot.libraryCheck).includes(f.target), false);
  } finally {
    gate.resolve();
    fs.opendir = openDirectory;
    try { await pending; } finally { unsubscribe(); }
  }
  const finished = (await f.client().getSnapshot()).libraryCheck;
  assert.equal(finished?.phase, 'already-downloaded');
  assert.ok(finished.files >= 1 && finished.candidates >= 1);
});
for (const remote of [false,true]) test(`${remote ? 'Remote' : 'Local'} rule check finds a pre-existing library movie after restart`, async t => {
  const f = await setup(t, remote);
  const movies = path.join(f.target, 'Movies');
  await fs.mkdir(movies);
  await fs.writeFile(path.join(movies, 'Fixture (2024) - WEB-DL.mkv'), 'synthetic video');
  await f.client().execute('addRule', [{folderId:'0', folderName:'Fixture', downloadDirectory:movies,
    extensions:['mkv'], minSizeBytes:0, keepFolderStructure:false, versionProtection:true, deleteAfterDownload:false}]);
  await f.close();
  await f.connect();
  assert.deepEqual((await f.client().getSnapshot()).jobs, []);
  assert.deepEqual(await f.client().execute('listTransfers'), []);

  await f.client().execute('checkRules');
  const snapshot = await f.client().getSnapshot();
  assert.equal(snapshot.jobs.length, 1);
  assert.equal(snapshot.jobs[0].libraryVersion?.state, 'already-downloaded');
  assert.equal(snapshot.libraryCheck?.phase, 'already-downloaded');
  assert.deepEqual(f.calls.blobs, []);
  assert.deepEqual(f.calls.deletes, []);
});
for (const remote of [false,true]) test(`${remote ? 'Remote' : 'Local'} reports the configured library offline and queues no download`, async t => {
  const f = await setup(t, remote);
  await fs.rename(f.target, f.target + '-offline');
  await assert.rejects(f.client().execute('downloadFile', ['2', {versionProtection:true, deleteAfterDownload:false}]),
    /selected library folder is unavailable/);
  const snapshot = await f.client().getSnapshot();
  assert.equal(snapshot.libraryCheck?.phase, 'unavailable');
  assert.deepEqual(snapshot.jobs, []);
  assert.deepEqual(f.calls.blobs, []);
  assert.deepEqual(f.calls.deletes, []);
});
for (const remote of [false,true]) test(`${remote ? 'Remote' : 'Local'} duplicate and delayed cleanup survive restart`, async t => {
  const f = await setup(t,remote);
  const result = await f.firstAndDuplicate();
  const repeated = await f.client().execute('downloadFile',['2',{versionProtection:true,deleteAfterDownload:true}]);
  assert.equal(repeated.jobId,result.duplicate);
  assert.equal((await f.job(result.duplicate)).libraryVersion.cleanup.dueAt,result.due);
  f.advance(week-1); await f.engine().tickSchedules();
  assert.deepEqual(f.calls.deletes,[]);
  await f.close(); await f.connect();
  assert.equal((await f.job(result.duplicate)).libraryVersion.cleanup.dueAt,result.due);
  f.advance(1); await f.engine().tickSchedules();
  await until(async()=> (await f.job(result.duplicate))?.libraryVersion?.cleanup?.state === 'removed');
  assert.deepEqual(f.calls.deletes,['2']);
  f.advance(120000); await f.engine().tickSchedules();
  assert.deepEqual(f.calls.deletes,['2']);
  assert.deepEqual(f.calls.blobs,['1']);
});
test('Keep on put.io cancels the pending duplicate cleanup across restart', async t => {
  const f = await setup(t);
  const result = await f.firstAndDuplicate();
  await f.client().execute('reviewLibraryVersion',[result.duplicate,'keep-cloud']);
  assert.equal((await f.job(result.duplicate)).libraryVersion.cleanup.state,'kept');
  await f.close(); await f.connect(); f.advance(week); await f.engine().tickSchedules();
  assert.equal((await f.job(result.duplicate)).libraryVersion.cleanup.state,'kept');
  assert.deepEqual(f.calls.deletes,[]);
});
test('a missing retained copy holds the due cleanup', async t => {
  const f = await setup(t);
  const result = await f.firstAndDuplicate();
  await fs.unlink(path.join(f.target,'Fixture.2024.mkv'));
  f.advance(week); await f.engine().tickSchedules();
  await until(async()=> (await f.job(result.duplicate))?.libraryVersion?.cleanup?.state === 'held');
  assert.deepEqual(f.calls.deletes,[]);
});

test('a normal manual keep suppresses pending removal even during source verification and after restart', async t => {
  const f = await setup(t);
  const result = await f.firstAndDuplicate();
  const gate = f.blockNextGet();
  f.advance(week); await f.engine().tickSchedules();
  await gate.entered;
  const request = f.client().execute('downloadFile',['2',{deleteAfterDownload:false}]);
  gate.release();
  await request;
  await until(async()=> (await f.job(result.duplicate))?.libraryVersion?.cleanup?.state === 'kept');
  assert.deepEqual(f.calls.deletes,[]);
  await f.close(); await f.connect(); f.advance(120000); await f.engine().tickSchedules();
  assert.equal((await f.job(result.duplicate)).libraryVersion.cleanup.state,'kept');
  assert.deepEqual(f.calls.deletes,[]);
});
test('overlapping rules can authorize one existing skip after an inherited false cleanup policy', async t => {
  const f = await setup(t);
  const first = await f.client().execute('downloadFile',['1',{versionProtection:true,deleteAfterDownload:false}]);
  await until(async()=> (await f.job(first.jobId))?.status === 'completed');
  const rule = {folderId:'0',folderName:'Fixture',downloadDirectory:f.target,extensions:[],minSizeBytes:0,keepFolderStructure:false,versionProtection:true};
  await f.client().execute('addRule',[rule]);
  await f.client().execute('checkRules');
  let snapshot = await f.client().getSnapshot();
  const skipped = snapshot.jobs.find(job=>job.fileId === '2');
  assert.equal(skipped?.status,'skipped');
  assert.equal(skipped.libraryVersion.state,'already-downloaded');
  assert.equal(skipped.libraryVersion.cleanup,undefined);
  await f.client().execute('addRule',[{...rule,deleteAfterDownload:true}]);
  await f.client().execute('checkRules');
  snapshot = await f.client().getSnapshot();
  const copies = snapshot.jobs.filter(job=>job.fileId === '2');
  assert.equal(copies.length,1);
  assert.equal(copies[0].libraryVersion.cleanup.state,'scheduled');
  const due = copies[0].libraryVersion.cleanup.dueAt;
  await f.client().execute('checkRules');
  assert.equal((await f.job(skipped.id)).libraryVersion.cleanup.dueAt,due);
  await f.close(); await f.connect();
  assert.equal((await f.job(skipped.id)).libraryVersion.cleanup.dueAt,due);
  f.advance(week); await f.engine().tickSchedules();
  await until(async()=> (await f.job(skipped.id))?.libraryVersion?.cleanup?.state === 'removed');
  assert.deepEqual(f.calls.deletes,['2']);
  assert.deepEqual(f.calls.blobs,['1']);
});
test('switching account while due source lookup is blocked never dispatches with the new token', async t => {
  const f = await setup(t);
  const result = await f.firstAndDuplicate();
  const gate = f.blockNextGet();
  f.advance(week); await f.engine().tickSchedules(); await gate.entered;
  await f.client().execute('saveSettings',[{token:'switched-fixture'}]);
  gate.release();
  await until(async()=> ['held','unknown'].includes((await f.job(result.duplicate))?.libraryVersion?.cleanup?.state));
  assert.deepEqual(f.calls.deletes,[]);
  assert.deepEqual(f.calls.deleteTokens,[]);
  assert.equal(f.files.has('2'),true);
});
test('a due file with missing or malformed file type is held despite other valid evidence', async t => {
  for (const fileType of [undefined, 'UNRECOGNIZED']) {
    await t.test(String(fileType), async subtest => {
      const f = await setup(subtest);
      const result = await f.firstAndDuplicate();
      f.files.set('2',{...f.files.get('2'),file_type:fileType});
      f.advance(week); await f.engine().tickSchedules();
      await until(async()=> (await f.job(result.duplicate))?.libraryVersion?.cleanup?.state === 'held');
      assert.deepEqual(f.calls.deletes,[]);
      assert.equal(f.files.has('2'),true);
    });
  }
});
test('pause queued behind another command stops due cleanup before dispatch', async t => {
  const f = await setup(t);
  const result = await f.firstAndDuplicate();
  const sourceGate = f.blockNextGet();
  f.advance(week); await f.engine().tickSchedules(); await sourceGate.entered;
  const listGate = f.blockNextList();
  const listing = f.client().execute('listFiles',['0']); await listGate.entered;
  const pausing = f.client().execute('pause');
  try {
    sourceGate.release();
    await until(async()=> ['held','removed'].includes((await f.job(result.duplicate))?.libraryVersion?.cleanup?.state));
    assert.equal((await f.job(result.duplicate)).libraryVersion.cleanup.state,'held');
    assert.deepEqual(f.calls.deletes,[]);
    assert.equal(f.files.has('2'),true);
  } finally { listGate.release(); await listing; await pausing; }
  assert.equal((await f.client().getSnapshot()).paused,true);
});
for (const remote of [false,true]) test(`${remote ? 'Remote' : 'Local'} clears a settled duplicate but preserves a scheduled cleanup`, async t => {
  const f = await setup(t, remote);
  await fs.writeFile(path.join(f.target,'Fixture.2024.mkv'),'synthetic video');
  const settled = await f.client().execute('downloadFile',['1',{versionProtection:true,deleteAfterDownload:false}]);
  const pending = await f.client().execute('downloadFile',['2',{versionProtection:true,deleteAfterDownload:true}]);
  assert.equal((await f.job(settled.jobId)).status,'skipped');
  assert.equal((await f.job(pending.jobId)).libraryVersion.cleanup.state,'scheduled');
  await f.client().execute('clearDownloads');
  assert.equal(await f.job(settled.jobId),undefined);
  assert.equal((await f.job(pending.jobId)).libraryVersion.cleanup.state,'scheduled');
  await f.close(); await f.connect();
  assert.equal(await f.job(settled.jobId),undefined);
  assert.equal((await f.job(pending.jobId)).libraryVersion.cleanup.state,'scheduled');
});
