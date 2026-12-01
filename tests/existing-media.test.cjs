const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createEngine } = require('../dist/engine/engine');

const credentials = {available:()=>false,encrypt:()=>{throw Error('unexpected')},decrypt:()=>{throw Error('unexpected')}};
const identity = {kind:'movie',title:'Fixture Movie',year:2020,tmdbId:345};

test('existing library stays independent of jobs, preserves keep-name metadata and reconciles a move after restart', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'existing-media-')));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const root = path.join(dir,'library'); await fs.mkdir(root);
  const video = path.join(root,'unusual.release.mkv'); await fs.writeFile(video,'generated video bytes');
  await fs.writeFile(path.join(root,'neighbor.txt'),'neighbor');
  const transport = async input => {
    const url = new URL(input);
    if (url.pathname === '/3/search/movie') return new Response(JSON.stringify({results:[{id:345,title:'Fixture Movie',release_date:'2020-01-01'}]}));
    throw Error('unexpected provider request');
  };
  const options = {stateDirectory:path.join(dir,'state'),credentials,transport,mediaProviders:{tmdbToken:'fixture'},roots:[{id:'library',label:'Library',path:root}]};
  let engine = await createEngine(options);
  t.after(async()=>{if(engine) await engine.close()});
  assert.deepEqual((await engine.getSnapshot()).jobs,[]);
  const list = await engine.execute('listExistingMedia',[{rootId:'library',relativePath:''}]);
  assert.equal(list.entries[0].relativePath,'unusual.release.mkv');
  await assert.rejects(engine.execute('listExistingMedia',[{rootId:'library',relativePath:'../'}]),/Invalid library path/);
  const discovery = await engine.execute('previewExistingMedia',[{rootId:'library',relativePath:'unusual.release.mkv',query:'Fixture Movie',kind:'movie',writeMetadata:false,languages:[]}]);
  assert.equal(discovery.candidates.length,1);
  assert.equal(discovery.candidates[0].relativePath,path.join('Movies','Fixture Movie (2020) [tmdbid-345].mkv'));
  await assert.rejects(engine.execute('getExistingMediaOperation',['__proto__']),/Invalid operation ID/);
  await assert.rejects(engine.execute('previewExistingMedia',[{rootId:'library',relativePath:'unusual.release.mkv',identity,writeMetadata:true,languages:[]}]),/current discovery/);
  const metadata = await engine.execute('previewExistingMedia',[{rootId:'library',relativePath:'unusual.release.mkv',discoveryToken:discovery.token,candidate:0,writeMetadata:true,languages:[]}]);
  assert.deepEqual(metadata.metadataPaths,['unusual.release.nfo']);
  assert.equal(await fs.stat(path.join(root,'unusual.release.nfo')).then(()=>true,()=>false),false);
  const saved = await engine.execute('applyExistingMedia',[{operationId:'metadata-1',previewToken:metadata.token}]);
  assert.equal(saved.status,'complete');
  assert.equal(saved.destinationRelativePath,'unusual.release.mkv');
  assert.deepEqual(saved.metadataPaths,['unusual.release.nfo']);
  assert.match(await fs.readFile(path.join(root,'unusual.release.nfo'),'utf8'),/<tmdbid>345<\/tmdbid>/);
  assert.equal(await fs.readFile(video,'utf8'),'generated video bytes');
  assert.equal(await fs.readFile(path.join(root,'neighbor.txt'),'utf8'),'neighbor');
  assert.deepEqual((await engine.getSnapshot()).jobs,[]);
  const move = await engine.execute('previewExistingMedia',[{rootId:'library',relativePath:'unusual.release.mkv',destinationRelativePath:'sub/renamed.mkv',writeMetadata:false,languages:[]}]);
  assert.deepEqual(move.companions,['unusual.release.nfo']);
  assert.equal((await engine.execute('applyExistingMedia',[{operationId:'move-1',previewToken:move.token}])).status,'complete');
  await engine.close(); engine = undefined;
  const stateFile = path.join(dir,'state','engine.json');
  const state = JSON.parse(await fs.readFile(stateFile,'utf8'));
  state.existingMediaReceipts['move-1'].status = 'in-progress';
  await fs.writeFile(stateFile,JSON.stringify(state));
  engine = await createEngine(options);
  assert.equal((await engine.execute('getExistingMediaOperation',['move-1'])).status,'needs-review');
  assert.equal((await engine.execute('applyExistingMedia',[{operationId:'move-1',previewToken:move.token}])).status,'complete');
  assert.equal(await fs.readFile(path.join(root,'sub','renamed.mkv'),'utf8'),'generated video bytes');
  assert.match(await fs.readFile(path.join(root,'sub','renamed.nfo'),'utf8'),/<tmdbid>345<\/tmdbid>/);
  assert.equal(await fs.stat(video).then(()=>true,()=>false),false);
  assert.deepEqual((await engine.getSnapshot()).jobs,[]);
});

test('metadata conflict created after preview prevents every part of a move', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'existing-nfo-race-')));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const root = path.join(dir,'library'); await fs.mkdir(root);
  await fs.writeFile(path.join(root,'movie.mkv'),'original video');
  await fs.writeFile(path.join(root,'movie.en.srt'),'original companion');
  const transport = async () => Response.json({results:[{id:345,title:'Fixture Movie',release_date:'2020-01-01'}]});
  const engine = await createEngine({stateDirectory:path.join(dir,'state'),credentials,transport,mediaProviders:{tmdbToken:'fixture'},roots:[{id:'library',label:'Library',path:root}]});
  t.after(()=>engine.close());
  const discovery = await engine.execute('previewExistingMedia',[{rootId:'library',relativePath:'movie.mkv',query:'Fixture Movie',kind:'movie',writeMetadata:false,languages:[]}]);
  const preview = await engine.execute('previewExistingMedia',[{rootId:'library',relativePath:'movie.mkv',discoveryToken:discovery.token,candidate:0,destinationRelativePath:'new.mkv',writeMetadata:true,languages:[]}]);
  await fs.writeFile(path.join(root,'new.nfo'),'someone else metadata');
  const result = await engine.execute('applyExistingMedia',[{operationId:'late-conflict',previewToken:preview.token}]);
  assert.equal(result.status,'needs-review');
  assert.equal((await engine.execute('applyExistingMedia',[{operationId:'late-conflict',previewToken:preview.token}])).status,'needs-review');
  assert.equal(await fs.readFile(path.join(root,'movie.mkv'),'utf8'),'original video');
  assert.equal(await fs.readFile(path.join(root,'movie.en.srt'),'utf8'),'original companion');
  assert.equal(await fs.readFile(path.join(root,'new.nfo'),'utf8'),'someone else metadata');
  assert.equal(await fs.stat(path.join(root,'new.mkv')).then(()=>true,()=>false),false);
  assert.equal(await fs.stat(path.join(root,'new.en.srt')).then(()=>true,()=>false),false);
});

test('stale previews and occupied targets leave generated files unchanged', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'existing-media-conflict-')));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const root = path.join(dir,'library'); await fs.mkdir(root);
  await fs.writeFile(path.join(root,'movie.mkv'),'first');
  await fs.writeFile(path.join(root,'occupied.mkv'),'other');
  const engine = await createEngine({stateDirectory:path.join(dir,'state'),credentials,roots:[{id:'library',label:'Library',path:root}]});
  t.after(()=>engine.close());
  const input = {rootId:'library',relativePath:'movie.mkv',destinationRelativePath:'occupied.mkv',writeMetadata:false,languages:[]};
  const conflict = await engine.execute('previewExistingMedia',[input]);
  assert.deepEqual(conflict.collisions,['occupied.mkv']);
  await assert.rejects(engine.execute('applyExistingMedia',[{operationId:'conflict',previewToken:conflict.token}]),/conflicts/);
  const stale = await engine.execute('previewExistingMedia',[{...input,destinationRelativePath:'new.mkv'}]);
  await fs.writeFile(path.join(root,'movie.mkv'),'changed');
  const result = await engine.execute('applyExistingMedia',[{operationId:'stale',previewToken:stale.token}]);
  assert.equal(result.status,'needs-review');
  assert.equal(await fs.readFile(path.join(root,'occupied.mkv'),'utf8'),'other');
  assert.equal(await fs.readFile(path.join(root,'movie.mkv'),'utf8'),'changed');
  assert.equal(await fs.stat(path.join(root,'new.mkv')).then(()=>true,()=>false),false);
});

test('authenticated Remote lost reply reconciles an interrupted move after two engine restarts', async t => {
  const http = require('node:http');
  const {randomBytes} = require('node:crypto');
  const {startRemoteServer} = require('../dist/server/server');
  const {RemoteEngine} = require('../dist/remote/client');
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'existing-remote-recovery-')));
  const root = path.join(dir,'library'); await fs.mkdir(root);
  const source = path.join(root,'movie.mkv'), destination = path.join(root,'renamed.mkv');
  await fs.writeFile(source,'fixture video'); await fs.writeFile(path.join(root,'neighbor.txt'),'untouched');
  const token = randomBytes(32).toString('base64url');
  const options = {stateDirectory:path.join(dir,'state'),credentials,roots:[{id:'root',label:'Library',path:root}]};
  let engine, server, client;
  const start = async () => {
    engine = await createEngine(options);
    server = await startRemoteServer(engine,{host:'127.0.0.1',port:0,clientToken:token});
    client = new RemoteEngine({url:`http://127.0.0.1:${server.address.port}`,token});
  };
  const stop = async () => { await client.close(); await server.close(); await engine.close(); client=server=engine=undefined; };
  t.after(async()=>{await client?.close();await server?.close();await engine?.close();await fs.rm(dir,{recursive:true,force:true})});
  await start();
  const preview = await client.execute('previewExistingMedia',[{rootId:'root',relativePath:'movie.mkv',destinationRelativePath:'renamed.mkv',writeMetadata:false,languages:[]}]);
  const originalUnlink = fs.unlink;
  let reached; const interrupted = new Promise(resolve=>{reached=resolve});
  fs.unlink = async file => {
    if (file === source) { reached(); throw Object.assign(new Error('injected interruption'),{code:'EIO'}); }
    return originalUnlink(file);
  };
  try {
    const body = JSON.stringify({command:'applyExistingMedia',args:[{operationId:'lost-move',previewToken:preview.token}]});
    const request = http.request({host:'127.0.0.1',port:server.address.port,path:'/v2/commands',method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','content-length':Buffer.byteLength(body)}});
    request.on('error',()=>{}); request.end(body);
    await interrupted; request.destroy();
    const deadline = Date.now()+5000;
    while ((await client.execute('getExistingMediaOperation',['lost-move']))?.status !== 'needs-review') {
      if (Date.now()>deadline) throw Error('operation did not settle');
      await new Promise(resolve=>setTimeout(resolve,10));
    }
  } finally { fs.unlink = originalUnlink; }
  assert.equal(await fs.readFile(source,'utf8'),'fixture video');
  assert.equal(await fs.readFile(destination,'utf8'),'fixture video');
  await stop(); await start(); await stop(); await start();
  const result = await client.execute('applyExistingMedia',[{operationId:'lost-move',previewToken:preview.token}]);
  assert.equal(result.status,'complete');
  assert.equal(await fs.readFile(destination,'utf8'),'fixture video');
  assert.equal(await fs.stat(source).then(()=>true,()=>false),false);
  assert.equal(await fs.readFile(path.join(root,'neighbor.txt'),'utf8'),'untouched');
});

test('partial subtitle outcome retries only missing language after two engine restarts', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'existing-subtitle-retry-')));
  const root = path.join(dir,'library'); await fs.mkdir(root);
  await fs.writeFile(path.join(root,'Fixture.Movie.2020.mkv'),'video');
  await fs.writeFile(path.join(root,'neighbor.txt'),'untouched');
  const text = id => `1\n00:00:01,000 --> 00:00:02,000\nFixture ${id}\n`;
  let failSpanish = true; const searches = [];
  const transport = async (input,init={}) => {
    const url = new URL(input);
    if (url.pathname === '/3/search/movie') return Response.json({results:[{id:345,title:'Fixture Movie',release_date:'2020-01-01'}]});
    if (url.pathname.endsWith('/subtitles')) {
      const language = url.searchParams.get('languages'); searches.push(language);
      if (language === 'es' && failSpanish) return new Response('',{status:500});
      const ids = language === 'en' ? [1,2,3] : [4,5,6];
      return Response.json({data:ids.map(id=>({attributes:{language,foreign_parts_only:false,hearing_impaired:false,moviehash_match:false,release:'Fixture.Movie.2020',feature_details:{tmdb_id:345},files:[{file_id:id}]}}))});
    }
    if (url.pathname.endsWith('/download')) return Response.json({link:`https://dl.opensubtitles.com/${JSON.parse(init.body).file_id}`});
    if (url.hostname === 'dl.opensubtitles.com') return new Response(text(url.pathname.slice(1)));
    throw Error('unexpected provider request');
  };
  const options = {stateDirectory:path.join(dir,'state'),credentials,transport,mediaProviders:{tmdbToken:'fixture',openSubtitlesKey:'fixture'},roots:[{id:'root',label:'Library',path:root}]};
  let engine = await createEngine(options);
  t.after(async()=>{await engine?.close();await fs.rm(dir,{recursive:true,force:true})});
  const discovery = await engine.execute('previewExistingMedia',[{rootId:'root',relativePath:'Fixture.Movie.2020.mkv',writeMetadata:false,languages:[]}]);
  const preview = await engine.execute('previewExistingMedia',[{rootId:'root',relativePath:'Fixture.Movie.2020.mkv',discoveryToken:discovery.token,candidate:0,writeMetadata:false,languages:['en','es']}]);
  const first = await engine.execute('applyExistingMedia',[{operationId:'captions',previewToken:preview.token}]);
  assert.equal(first.subtitles.en.status,'complete'); assert.equal(first.subtitles.es.status,'unavailable');
  const before = await Promise.all((await fs.readdir(root)).filter(name=>name.includes('.en.')).sort().map(async name=>[name,await fs.readFile(path.join(root,name),'utf8')]));
  assert.equal(before.length,3);
  await engine.close(); engine = await createEngine(options); await engine.close(); engine = await createEngine(options);
  failSpanish = false; searches.length = 0;
  const retried = await engine.execute('applyExistingMedia',[{operationId:'captions',previewToken:preview.token}]);
  assert.equal(retried.subtitles.en.status,'complete'); assert.equal(retried.subtitles.es.status,'complete');
  assert.ok(searches.length); assert.ok(searches.every(language=>language === 'es'));
  const after = await Promise.all((await fs.readdir(root)).filter(name=>name.includes('.en.')).sort().map(async name=>[name,await fs.readFile(path.join(root,name),'utf8')]));
  assert.deepEqual(after,before); assert.equal(await fs.readFile(path.join(root,'neighbor.txt'),'utf8'),'untouched');
});
