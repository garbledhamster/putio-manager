const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { verifyMediaFile, writeMediaNfo } = require('../dist/core/media-files');
const { DownloadQueue } = require('../dist/core/downloads');

test('media proof rejects changed content and occupied metadata is preserved', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'media-proof-')));
  t.after(() => fs.rm(root, { recursive:true, force:true }));
  const file = path.join(root,'movie.mkv'); await fs.writeFile(file,'data');
  const stat = await fs.lstat(file,{bigint:true});
  const proof = { version:1, intent:'run', kind:'file', partial:'.putio-test.download', finalization:{phase:'published',verification:'verified',dev:String(stat.dev),ino:String(stat.ino),length:4,sha256:crypto.createHash('sha256').update('data').digest('hex')} };
  await verifyMediaFile(root,file,proof);
  await fs.writeFile(file,'evil');
  await assert.rejects(verifyMediaFile(root,file,proof), /changed/);
  const nfo = path.join(root,'movie.nfo'); await fs.writeFile(nfo,'existing');
  await assert.rejects(writeMediaNfo(root,[{path:nfo,contents:'replacement'}]), {code:'EEXIST'});
  assert.equal(await fs.readFile(nfo,'utf8'),'existing');
  await writeMediaNfo(root,[{path:nfo,contents:'existing'}]);
});

test('repeat admission uses original requested path after media destination changes', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'media-dedup-')));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const q = new DownloadQueue(() => 1, () => {}, async () => new Response('data'));
  q.paused = true;
  const file = {id:'1',name:'release.mkv',size:4};
  const planned = path.join(root,'Movie','Movie.mkv');
  const first = await q.enqueue(file,root,async () => 'http://fixture',undefined,root,undefined,{destination:planned});
  const second = await q.enqueue(file,root,async () => 'http://fixture',undefined,root);
  assert.equal(first,second); assert.equal(q.jobs.length,1);
  assert.equal(q.recovery[first].requestedDestination,path.join(root,'release.mkv'));
});

test('manual rename checks stale previews and remains verifiable after restart', async t => {
  const { createEngine } = require('../dist/engine/engine');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'media-edit-')));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const target = path.join(root,'target'); await fs.mkdir(target);
  const credentials = {available:()=>false,encrypt:()=>{throw Error('unexpected')},decrypt:()=>{throw Error('unexpected')}};
  const json = data => new Response(JSON.stringify(data),{headers:{'Content-Type':'application/json'}});
  const transport = async input => {
    const u = new URL(input);
    if (u.pathname === '/account/info') return json({status:'OK'});
    if (u.pathname === '/files/1') return json({status:'OK',file:{id:1,parent_id:0,name:'release.mkv',size:4,file_type:'FILE'}});
    if (u.pathname === '/files/1/url') return json({status:'OK',url:'http://fixture.test/bytes'});
    if (u.pathname === '/bytes') return new Response('data');
    throw Error('unexpected request');
  };
  const options = {stateDirectory:path.join(root,'state'),credentials,apiBase:'http://fixture.test/',token:'fixture',transport,roots:[{id:'root',label:'Root',path:target}]};
  let engine = await createEngine(options);
  await engine.execute('selectDownloadRoot',['root']);
  const {jobId} = await engine.execute('downloadFile',['1']);
  const deadline = Date.now()+5000;
  while ((await engine.getSnapshot()).jobs[0].status !== 'completed') { if (Date.now()>deadline) throw Error('download timeout: '+JSON.stringify((await engine.getSnapshot()).jobs[0])); await new Promise(resolve=>setTimeout(resolve,10)); }
  await fs.writeFile(path.join(target,'release.nfo'),'fixture metadata');
  await fs.writeFile(path.join(target,'release.en.srt'),'fixture subtitle');
  await fs.writeFile(path.join(target,'release.en.os-5.srt'),'provider subtitle');
  const preview = await engine.execute('previewMedia',[jobId]);
  await assert.rejects(engine.execute('applyMedia',[jobId,preview.token,{mode:'rename',filename:'renamed.mkv',relativePath:'../escape.mkv',languages:[]}]), /Invalid media destination/);
  await engine.execute('applyMedia',[jobId,preview.token,{mode:'rename',filename:'renamed.mkv',relativePath:'show/renamed.mkv',languages:[]}]);
  await assert.rejects(engine.execute('applyMedia',[jobId,preview.token,{mode:'keep',languages:[]}]),/stale/);
  assert.equal(await fs.readFile(path.join(target,'show','renamed.mkv'),'utf8'),'data');
  assert.equal(await fs.readFile(path.join(target,'show','renamed.nfo'),'utf8'),'fixture metadata');
  assert.equal(await fs.readFile(path.join(target,'show','renamed.en.srt'),'utf8'),'fixture subtitle');
  assert.equal(await fs.readFile(path.join(target,'show','renamed.en.os-5.srt'),'utf8'),'provider subtitle');
  await assert.rejects(fs.stat(path.join(target,'release.en.srt')), {code:'ENOENT'});
  await engine.close(); engine = await createEngine(options);
  const restored = (await engine.getSnapshot()).jobs[0];
  assert.equal(restored.status,'completed'); assert.equal(restored.destination,path.join(target,'show','renamed.mkv'));
  await engine.close();
  const statePath = path.join(root,'state','engine.json');
  const state = JSON.parse(await fs.readFile(statePath,'utf8'));
  const oldPath = path.join(target,'show','renamed.mkv'), recoveredPath = path.join(target,'recovered.mkv');
  await fs.link(oldPath,recoveredPath);
  const oldSub = path.join(target,'show','renamed.en.srt'), newSub = path.join(target,'recovered.en.srt');
  const subStat = await fs.lstat(oldSub,{bigint:true}); await fs.link(oldSub,newSub);
  state.recovery[jobId].mediaMove = {from:oldPath,to:recoveredPath,phase:'prepared',companions:[{from:oldSub,to:newSub,dev:String(subStat.dev),ino:String(subStat.ino),length:Number(subStat.size),sha256:crypto.createHash('sha256').update('fixture subtitle').digest('hex')}]};
  await fs.writeFile(statePath,JSON.stringify(state));
  engine = await createEngine(options);
  const recovered = (await engine.getSnapshot()).jobs[0];
  assert.equal(recovered.status,'completed'); assert.equal(recovered.destination,recoveredPath);
  await assert.rejects(fs.stat(oldPath),{code:'ENOENT'});
  assert.equal(await fs.readFile(recoveredPath,'utf8'),'data');
  assert.equal(await fs.readFile(newSub,'utf8'),'fixture subtitle');
  await assert.rejects(fs.stat(oldSub),{code:'ENOENT'});
  await engine.close();
});

test('staged media rename survives released anchors and recovery', async t => {
  const { createEngine } = require('../dist/engine/engine');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'media-edit-')));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const target = path.join(root,'target'); await fs.mkdir(target); const staging = path.join(root,'staging'); await fs.mkdir(staging);
  const credentials = {available:()=>false,encrypt:()=>{throw Error('unexpected')},decrypt:()=>{throw Error('unexpected')}};
  const json = data => new Response(JSON.stringify(data),{headers:{'Content-Type':'application/json'}});
  const transport = async input => {
    const u = new URL(input);
    if (u.pathname === '/account/info') return json({status:'OK'});
    if (u.pathname === '/files/1') return json({status:'OK',file:{id:1,parent_id:0,name:'release.mkv',size:4,file_type:'FILE'}});
    if (u.pathname === '/files/1/url') return json({status:'OK',url:'http://fixture.test/bytes'});
    if (u.pathname === '/bytes') return new Response('data');
    throw Error('unexpected request');
  };
  const options = {stateDirectory:path.join(root,'state'),credentials,apiBase:'http://fixture.test/',token:'fixture',transport,stagingDirectory:staging,roots:[{id:'root',label:'Root',path:target}]};
  let engine = await createEngine(options);
  await engine.execute('selectDownloadRoot',['root']);
  await engine.execute('saveSettings',[{stageDownloads:true,stagingDirectory:staging,stagingMinimumFreeBytes:0}]);
  const {jobId} = await engine.execute('downloadFile',['1']);
  const deadline = Date.now()+5000;
  while ((await engine.getSnapshot()).jobs[0].status !== 'completed') { if (Date.now()>deadline) throw Error('download timeout: '+JSON.stringify((await engine.getSnapshot()).jobs[0])); await new Promise(resolve=>setTimeout(resolve,10)); }
  await fs.writeFile(path.join(target,'release.nfo'),'fixture metadata');
  await fs.writeFile(path.join(target,'release.en.srt'),'fixture subtitle');
  await fs.writeFile(path.join(target,'release.en.os-5.srt'),'provider subtitle');
  const preview = await engine.execute('previewMedia',[jobId]);
  await assert.rejects(engine.execute('applyMedia',[jobId,preview.token,{mode:'rename',filename:'renamed.mkv',relativePath:'../escape.mkv',languages:[]}]), /Invalid media destination/);
  await engine.execute('applyMedia',[jobId,preview.token,{mode:'rename',filename:'renamed.mkv',relativePath:'show/renamed.mkv',languages:[]}]);
  await assert.rejects(engine.execute('applyMedia',[jobId,preview.token,{mode:'keep',languages:[]}]),/stale/);
  assert.equal(await fs.readFile(path.join(target,'show','renamed.mkv'),'utf8'),'data');
  assert.equal(await fs.readFile(path.join(target,'show','renamed.nfo'),'utf8'),'fixture metadata');
  assert.equal(await fs.readFile(path.join(target,'show','renamed.en.srt'),'utf8'),'fixture subtitle');
  assert.equal(await fs.readFile(path.join(target,'show','renamed.en.os-5.srt'),'utf8'),'provider subtitle');
  await assert.rejects(fs.stat(path.join(target,'release.en.srt')), {code:'ENOENT'});
  await engine.close(); engine = await createEngine(options);
  const restored = (await engine.getSnapshot()).jobs[0];
  assert.equal(restored.status,'completed'); assert.equal(restored.destination,path.join(target,'show','renamed.mkv'));
  await engine.close();
  const statePath = path.join(root,'state','engine.json');
  const state = JSON.parse(await fs.readFile(statePath,'utf8'));
  const oldPath = path.join(target,'show','renamed.mkv'), recoveredPath = path.join(target,'recovered.mkv');
  await fs.link(oldPath,recoveredPath);
  const oldSub = path.join(target,'show','renamed.en.srt'), newSub = path.join(target,'recovered.en.srt');
  const subStat = await fs.lstat(oldSub,{bigint:true}); await fs.link(oldSub,newSub);
  state.recovery[jobId].mediaMove = {from:oldPath,to:recoveredPath,phase:'prepared',companions:[{from:oldSub,to:newSub,dev:String(subStat.dev),ino:String(subStat.ino),length:Number(subStat.size),sha256:crypto.createHash('sha256').update('fixture subtitle').digest('hex')}]};
  await fs.writeFile(statePath,JSON.stringify(state));
  engine = await createEngine(options);
  const recovered = (await engine.getSnapshot()).jobs[0];
  assert.equal(recovered.status,'completed'); assert.equal(recovered.destination,recoveredPath);
  await assert.rejects(fs.stat(oldPath),{code:'ENOENT'});
  assert.equal(await fs.readFile(recoveredPath,'utf8'),'data');
  assert.equal(await fs.readFile(newSub,'utf8'),'fixture subtitle');
  await assert.rejects(fs.stat(oldSub),{code:'ENOENT'});
  await engine.close();
});


test('automatic rule plans canonical path before delivery and repeats do not duplicate', async t => {
  const { createEngine } = require('../dist/engine/engine');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'media-rule-')));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const target = path.join(root,'target'); await fs.mkdir(target);
  const credentials = {available:()=>false,encrypt:()=>{throw Error('unexpected')},decrypt:()=>{throw Error('unexpected')}};
  const json = data => new Response(JSON.stringify(data),{headers:{'Content-Type':'application/json'}});
  const file = {id:1,parent_id:0,name:'Harbor.Signal.2024.1080p.mkv',size:4,file_type:'FILE'};
  const transport = async input => {
    const u = new URL(input);
    if (u.hostname === 'api.themoviedb.org') return json({results:[{id:123,title:'Harbor Signal',release_date:'2024-01-01'}]});
    if (u.pathname === '/account/info') return json({status:'OK'});
    if (u.pathname === '/files/list') return json({status:'OK',files:[file]});
    if (u.pathname === '/files/1') return json({status:'OK',file});
    if (u.pathname === '/files/1/url') return json({status:'OK',url:'http://fixture.test/bytes'});
    if (u.pathname === '/bytes') return new Response('data');
    throw Error('unexpected request '+u.pathname);
  };
  const options = {stateDirectory:path.join(root,'state'),credentials,apiBase:'http://fixture.test/',token:'fixture',mediaProviders:{tmdbToken:'fixture'},transport,roots:[{id:'root',label:'Root',path:target}]};
  const engine = await createEngine(options);
  await engine.execute('selectDownloadRoot',['root']);
  await engine.execute('addRule',[{folderId:'0',folderName:'Root',downloadDirectory:target,extensions:[],minSizeBytes:0,keepFolderStructure:false,media:{enabled:true,languages:[]}}]);
  await engine.execute('checkRules');
  const deadline = Date.now()+5000; let job;
  do { job = (await engine.getSnapshot()).jobs[0]; if (job?.media?.status === 'ready') break; if (Date.now()>deadline) throw Error('media timeout: '+JSON.stringify(job)); await new Promise(resolve=>setTimeout(resolve,10)); } while (true);
  assert.equal(job.status,'completed'); assert.match(job.destination,/Harbor Signal \(2024\)/);
  assert.equal(await fs.readFile(job.destination,'utf8'),'data');
  await engine.execute('checkRules'); assert.equal((await engine.getSnapshot()).jobs.length,1);
  await engine.close();
});
for (const staged of [false,true]) test(`authenticated remote automatic media survives restart (${staged ? 'staged' : 'direct'})`, async t => {
  const {createEngine} = require('../dist/engine/engine'); const {startRemoteServer} = require('../dist/server/server'); const {RemoteEngine} = require('../dist/remote/client');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'media-remote-'))), target = path.join(root,'target'), staging = path.join(root,'stage');
  await fs.mkdir(target); await fs.mkdir(staging);
  const token = crypto.randomBytes(32).toString('base64url'), credentials = {available:()=>false,encrypt:()=>{throw Error('unexpected')},decrypt:()=>{throw Error('unexpected')}};
  const file = {id:1,parent_id:0,name:'Harbor.Signal.2024.1080p.mkv',size:4,file_type:'FILE'};
  const srt = '1\n00:00:01,000 --> 00:00:02,000\nFixture\n'; let attempts=[];
  const transport = async (input,init={}) => {
    const u = new URL(input);
    if (u.hostname === 'api.themoviedb.org') return Response.json({results:[{id:123,title:'Harbor Signal',release_date:'2024-01-01'}]});
    if (u.hostname === 'api.opensubtitles.com' && u.pathname.endsWith('/subtitles')) return Response.json({data:[1,2].map(id=>({attributes:{language:'en',foreign_parts_only:false,release:'Harbor.Signal.2024.1080p',feature_details:{tmdb_id:123},files:[{file_id:id,file_name:'fixture.srt'}]}}))});
    if (u.hostname === 'api.opensubtitles.com' && u.pathname.endsWith('/download')) {const id=JSON.parse(init.body).file_id; attempts.push(id); return id===1?new Response('',{status:500}):Response.json({link:'https://dl.opensubtitles.com/2'});}
    if (u.hostname === 'dl.opensubtitles.com') return new Response(srt);
    if (u.pathname === '/account/info') return Response.json({status:'OK'});
    if (u.pathname === '/files/list') return Response.json({status:'OK',files:[file]});
    if (u.pathname === '/files/1') return Response.json({status:'OK',file});
    if (u.pathname === '/files/1/url') return Response.json({status:'OK',url:'http://fixture.test/bytes'});
    if (u.pathname === '/bytes') return new Response('data');
    throw Error('unexpected request '+u.pathname);
  };
  const options={stateDirectory:path.join(root,'state'),credentials,apiBase:'http://fixture.test/',token:'fixture',mediaProviders:{tmdbToken:'fixture',openSubtitlesKey:'fixture'},transport,stagingDirectory:staging,roots:[{id:'root',label:'Root',path:target}]};
  let engine, server, client;
  const connect=async()=>{engine=await createEngine(options);server=await startRemoteServer(engine,{host:'127.0.0.1',port:0,clientToken:token});client=new RemoteEngine({url:`http://127.0.0.1:${server.address.port}`,token});};
  const close=async()=>{await client?.close();await server?.close();await engine?.close();client=server=engine=undefined;};
  t.after(async()=>{await close();await fs.rm(root,{recursive:true,force:true});});
  await connect(); await client.execute('selectDownloadRoot',['root']);
  let existingNfo;
  if (staged) {
    await client.execute('saveSettings', [{ stageDownloads: true, stagingDirectory: staging, stagingMinimumFreeBytes: 0 }]);
    const { planMedia } = require('../dist/core/media-metadata');
    const plan = planMedia(target, file.name, { kind: 'movie', title: 'Harbor Signal', year: 2024, tmdbId: 123 });
    existingNfo = plan.nfo[0].path;
    await fs.mkdir(path.dirname(existingNfo), { recursive: true });
    await fs.writeFile(existingNfo, '<movie><title>Owner metadata</title></movie>');
  }
  await client.execute('addRule',[{folderId:'0',folderName:'Root',downloadDirectory:target,extensions:[],minSizeBytes:0,keepFolderStructure:false,media:{enabled:true,languages:['en']}}]);
  await client.execute('checkRules'); const deadline=Date.now()+5000; let job;
  do {job=(await client.getSnapshot()).jobs[0]; if(job?.media?.subtitles?.en) break; if(Date.now()>deadline) throw Error('timeout '+JSON.stringify(job)); await new Promise(resolve=>setTimeout(resolve,15));} while(true);
  assert.equal(job.media.subtitles.en.status,'partial'); assert.equal(job.media.subtitles.en.saved,1); assert.deepEqual(attempts,[1,2]); assert.equal(await fs.readFile(job.destination,'utf8'),'data');
  assert.equal(job.media.status, staged ? 'needs-review' : 'ready');
  if (existingNfo) assert.equal(await fs.readFile(existingNfo, 'utf8'), '<movie><title>Owner metadata</title></movie>');
  const jobId=job.id, output=job.destination; await close(); await connect();
  job=(await client.getSnapshot()).jobs[0]; assert.equal(job.id,jobId);assert.equal(job.destination,output);assert.equal(job.status,'completed');
  const result=await client.execute('retryMediaSubtitles',[jobId,['en']]); assert.equal(result.subtitles.en.saved,1); assert.equal(await fs.readFile(output,'utf8'),'data');
});

test('pause aborts automatic subtitle work and resume continues the saved rule', async t => {
  const {createEngine}=require('../dist/engine/engine'); const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'media-pause-'))), target=path.join(root,'target'); await fs.mkdir(target);
  let engine;
  t.after(async()=>{ await engine?.close(); await fs.rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:30}); });
  const credentials={available:()=>false,encrypt:()=>{throw Error()},decrypt:()=>{throw Error()}};
  const file={id:1,parent_id:0,name:'Harbor.Signal.2024.1080p.mkv',size:4,file_type:'FILE'}; let downloadCalls=0, notify; const started=new Promise(resolve=>notify=resolve);
  const transport=async(input,init={})=>{const u=new URL(input);
    if(u.hostname==='api.themoviedb.org')return Response.json({results:[{id:123,title:'Harbor Signal',release_date:'2024-01-01'}]});
    if(u.hostname==='api.opensubtitles.com'&&u.pathname.endsWith('/subtitles'))return Response.json({data:[{attributes:{language:'en',foreign_parts_only:false,release:'Harbor.Signal.2024.1080p',feature_details:{tmdb_id:123},files:[{file_id:2,file_name:'fixture.srt'}]}}]});
    if(u.hostname==='api.opensubtitles.com'&&u.pathname.endsWith('/download')) {downloadCalls++;if(downloadCalls===1){notify();return await new Promise((resolve,reject)=>{init.signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true});});}return Response.json({link:'https://dl.opensubtitles.com/2'});}
    if(u.hostname==='dl.opensubtitles.com')return new Response('1\n00:00:01,000 --> 00:00:02,000\nFixture\n');
    if(u.pathname==='/account/info')return Response.json({status:'OK'}); if(u.pathname==='/files/list')return Response.json({status:'OK',files:[file]});
    if(u.pathname==='/files/1')return Response.json({status:'OK',file}); if(u.pathname==='/files/1/url')return Response.json({status:'OK',url:'http://fixture.test/bytes'}); if(u.pathname==='/bytes')return new Response('data'); throw Error('unexpected');};
  engine=await createEngine({stateDirectory:path.join(root,'state'),credentials,apiBase:'http://fixture.test/',token:'fixture',mediaProviders:{tmdbToken:'fixture',openSubtitlesKey:'fixture'},transport,roots:[{id:'root',label:'Root',path:target}]});
  await engine.execute('selectDownloadRoot',['root']); await engine.execute('addRule',[{folderId:'0',folderName:'Root',downloadDirectory:target,extensions:[],minSizeBytes:0,keepFolderStructure:false,media:{enabled:true,languages:['en']}}]);
  await engine.execute('checkRules'); await started; await engine.execute('pause'); let job=(await engine.getSnapshot()).jobs[0];
  assert.equal(job.media.status,'pending'); assert.equal(downloadCalls,1); await engine.execute('resume');
  const deadline=Date.now()+5000; do {job=(await engine.getSnapshot()).jobs[0];if(job.media.status==='ready')break;if(Date.now()>deadline)throw Error('timeout '+JSON.stringify(job));await new Promise(resolve=>setTimeout(resolve,10));} while(true);
  assert.equal(job.media.subtitles.en.saved,1); assert.equal(downloadCalls,2);
});

test('cancel aborts optional work and does not restart it on resume', async t => {
  const {createEngine}=require('../dist/engine/engine'); const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'media-pause-'))), target=path.join(root,'target'); await fs.mkdir(target);
  let engine;
  t.after(async()=>{ await engine?.close(); await fs.rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:30}); });
  const credentials={available:()=>false,encrypt:()=>{throw Error()},decrypt:()=>{throw Error()}};
  const file={id:1,parent_id:0,name:'Harbor.Signal.2024.1080p.mkv',size:4,file_type:'FILE'}; let downloadCalls=0, notify; const started=new Promise(resolve=>notify=resolve);
  const transport=async(input,init={})=>{const u=new URL(input);
    if(u.hostname==='api.themoviedb.org')return Response.json({results:[{id:123,title:'Harbor Signal',release_date:'2024-01-01'}]});
    if(u.hostname==='api.opensubtitles.com'&&u.pathname.endsWith('/subtitles'))return Response.json({data:[{attributes:{language:'en',foreign_parts_only:false,release:'Harbor.Signal.2024.1080p',feature_details:{tmdb_id:123},files:[{file_id:2,file_name:'fixture.srt'}]}}]});
    if(u.hostname==='api.opensubtitles.com'&&u.pathname.endsWith('/download')) {downloadCalls++;if(downloadCalls===1){notify();return await new Promise((resolve,reject)=>{init.signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true});});}return Response.json({link:'https://dl.opensubtitles.com/2'});}
    if(u.hostname==='dl.opensubtitles.com')return new Response('1\n00:00:01,000 --> 00:00:02,000\nFixture\n');
    if(u.pathname==='/account/info')return Response.json({status:'OK'}); if(u.pathname==='/files/list')return Response.json({status:'OK',files:[file]});
    if(u.pathname==='/files/1')return Response.json({status:'OK',file}); if(u.pathname==='/files/1/url')return Response.json({status:'OK',url:'http://fixture.test/bytes'}); if(u.pathname==='/bytes')return new Response('data'); throw Error('unexpected');};
  engine=await createEngine({stateDirectory:path.join(root,'state'),credentials,apiBase:'http://fixture.test/',token:'fixture',mediaProviders:{tmdbToken:'fixture',openSubtitlesKey:'fixture'},transport,roots:[{id:'root',label:'Root',path:target}]});
  await engine.execute('selectDownloadRoot',['root']); await engine.execute('addRule',[{folderId:'0',folderName:'Root',downloadDirectory:target,extensions:[],minSizeBytes:0,keepFolderStructure:false,media:{enabled:true,languages:['en']}}]);
  await engine.execute('checkRules'); await started; await engine.execute('cancelDownloads'); let job=(await engine.getSnapshot()).jobs[0];
  assert.equal(job.media.status,'needs-review'); assert.equal(downloadCalls,1);
  await engine.execute('pause'); await engine.execute('resume'); await new Promise(resolve=>setTimeout(resolve,100));
  job=(await engine.getSnapshot()).jobs[0]; assert.equal(job.media.status,'needs-review'); assert.equal(downloadCalls,1);
});

test('changed delivered video blocks subtitle publication', async t => {
  const {createEngine}=require('../dist/engine/engine'); const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'media-pause-'))), target=path.join(root,'target'); await fs.mkdir(target);
  let engine;
  t.after(async()=>{ await engine?.close(); await fs.rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:30}); });
  const credentials={available:()=>false,encrypt:()=>{throw Error()},decrypt:()=>{throw Error()}};
  const file={id:1,parent_id:0,name:'Harbor.Signal.2024.1080p.mkv',size:4,file_type:'FILE'}; let downloadCalls=0, notify, release; const started=new Promise(resolve=>notify=resolve); const gate=new Promise(resolve=>release=resolve);
  const transport=async(input,init={})=>{const u=new URL(input);
    if(u.hostname==='api.themoviedb.org')return Response.json({results:[{id:123,title:'Harbor Signal',release_date:'2024-01-01'}]});
    if(u.hostname==='api.opensubtitles.com'&&u.pathname.endsWith('/subtitles'))return Response.json({data:[{attributes:{language:'en',foreign_parts_only:false,release:'Harbor.Signal.2024.1080p',feature_details:{tmdb_id:123},files:[{file_id:2,file_name:'fixture.srt'}]}}]});
    if(u.hostname==='api.opensubtitles.com'&&u.pathname.endsWith('/download')) {downloadCalls++;if(downloadCalls===1){notify();await gate;}return Response.json({link:'https://dl.opensubtitles.com/2'});}
    if(u.hostname==='dl.opensubtitles.com')return new Response('1\n00:00:01,000 --> 00:00:02,000\nFixture\n');
    if(u.pathname==='/account/info')return Response.json({status:'OK'}); if(u.pathname==='/files/list')return Response.json({status:'OK',files:[file]});
    if(u.pathname==='/files/1')return Response.json({status:'OK',file}); if(u.pathname==='/files/1/url')return Response.json({status:'OK',url:'http://fixture.test/bytes'}); if(u.pathname==='/bytes')return new Response('data'); throw Error('unexpected');};
  engine=await createEngine({stateDirectory:path.join(root,'state'),credentials,apiBase:'http://fixture.test/',token:'fixture',mediaProviders:{tmdbToken:'fixture',openSubtitlesKey:'fixture'},transport,roots:[{id:'root',label:'Root',path:target}]});
  await engine.execute('selectDownloadRoot',['root']); await engine.execute('addRule',[{folderId:'0',folderName:'Root',downloadDirectory:target,extensions:[],minSizeBytes:0,keepFolderStructure:false,media:{enabled:true,languages:['en']}}]);
  await engine.execute('checkRules'); await started;
  let job=(await engine.getSnapshot()).jobs[0]; await fs.unlink(job.destination); await fs.writeFile(job.destination,'evil'); release();
  const deadline=Date.now()+5000; do {job=(await engine.getSnapshot()).jobs[0];if(job.media.status==='needs-review')break;if(Date.now()>deadline)throw Error('timeout '+JSON.stringify(job));await new Promise(resolve=>setTimeout(resolve,10));} while(true);
  assert.equal((await fs.readdir(path.dirname(job.destination))).filter(name=>name.endsWith('.srt')).length,0);
});

test('Windows state replacement retries sharing errors without losing the prior state', {skip:process.platform!=='win32'}, async t => {
  const {createEngine} = require('../dist/engine/engine');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'media-state-retry-')));
  const credentials = {available:()=>false,encrypt:()=>{throw Error('unexpected')},decrypt:()=>{throw Error('unexpected')}};
  const engine = await createEngine({stateDirectory:root,credentials});
  const statePath = path.join(root,'engine.json'); const initial=JSON.parse(await fs.readFile(statePath,'utf8'));
  const rename=fs.rename; let attempts=0, mode='recover'; const first=Object.assign(new Error('fixture sharing violation'),{code:'EPERM'});
  fs.rename=async(from,to)=>{
    if (String(to)===statePath) {
      attempts++;
      if (mode==='recover' && attempts<=2) { assert.equal(JSON.parse(await fs.readFile(statePath,'utf8')).paused,false); throw first; }
      if (mode==='eio') throw Object.assign(new Error('fixture I/O error'),{code:'EIO'});
      if (mode==='exhaust') throw attempts===1 ? first : Object.assign(new Error('later sharing violation'),{code:'EPERM'});
    }
    return rename(from,to);
  };
  t.after(async()=>{fs.rename=rename;await engine.close();await fs.rm(root,{recursive:true,force:true});});
  await engine.execute('pause');
  assert.ok(attempts>=3); let saved=JSON.parse(await fs.readFile(statePath,'utf8')); assert.equal(saved.id,initial.id);assert.equal(saved.paused,true);
  attempts=0;mode='eio';await assert.rejects(engine.execute('resume'),{code:'EIO'});assert.equal(attempts,1);
  saved=JSON.parse(await fs.readFile(statePath,'utf8'));assert.equal(saved.id,initial.id);assert.equal(saved.paused,true);
  attempts=0;mode='exhaust';await assert.rejects(engine.execute('resume'),error=>error===first);assert.equal(attempts,5);
  saved=JSON.parse(await fs.readFile(statePath,'utf8'));assert.equal(saved.id,initial.id);assert.equal(saved.paused,true);
  const pending=JSON.parse(await fs.readFile(statePath+'.tmp','utf8'));assert.equal(pending.id,initial.id);assert.equal(pending.paused,false);
});

test('completed-download keep-name match writes the actual basename NFO', async t => {
  const { createEngine } = require('../dist/engine/engine');
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'media-keep-name-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const target = path.join(root,'target'); await fs.mkdir(target);
  const credentials = {available:()=>false,encrypt:()=>{throw Error('unexpected')},decrypt:()=>{throw Error('unexpected')}};
  const json = value => new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});
  const transport = async input => {
    const url = new URL(input);
    if (url.pathname === '/account/info') return json({status:'OK'});
    if (url.pathname === '/files/1') return json({status:'OK',file:{id:1,parent_id:0,name:'Fixture.Movie.2020.release.mkv',size:4,file_type:'FILE'}});
    if (url.pathname === '/files/1/url') return json({status:'OK',url:'http://fixture.test/bytes'});
    if (url.pathname === '/bytes') return new Response('data');
    if (url.pathname === '/3/search/movie') return json({results:[{id:345,title:'Fixture Movie',release_date:'2020-01-01'}]});
    throw Error('unexpected request');
  };
  const engine = await createEngine({stateDirectory:path.join(root,'state'),credentials,token:'fixture',apiBase:'http://fixture.test/',transport,mediaProviders:{tmdbToken:'fixture'},roots:[{id:'root',label:'Root',path:target}]});
  t.after(()=>engine.close());
  await engine.execute('selectDownloadRoot',['root']);
  const {jobId} = await engine.execute('downloadFile',['1']);
  const deadline = Date.now()+5000;
  while ((await engine.getSnapshot()).jobs[0].status !== 'completed') {
    if (Date.now()>deadline) throw Error('download timeout');
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const preview = await engine.execute('previewMedia',[jobId]);
  assert.equal(preview.candidates.length,1);
  const result = await engine.execute('applyMedia',[jobId,preview.token,{mode:'keep',candidate:0,languages:[]}]);
  assert.equal(result.status,'ready');
  assert.match(await fs.readFile(path.join(target,'Fixture.Movie.2020.release.nfo'),'utf8'),/<tmdbid>345<\/tmdbid>/);
  assert.equal(await fs.readFile(path.join(target,'Fixture.Movie.2020.release.mkv'),'utf8'),'data');
});
