const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const m = require(path.join(process.env.PUTIO_TEST_DIST || '../dist', 'core/library-version-replacement'));
async function fixture(fn) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'putio-replacement-')));
  try {
    const file = path.join(root, 'film.mkv'); await fs.writeFile(file, 'original video');
    const copy = { root, path: file, proof: await m.captureLibraryFile(root, file) };
    await fn({ root, file, copy });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}
test('move and restore preserve the exact original and journal intents', async () => fixture(async ({file, copy}) => {
  const intent = m.planLibraryMove(copy), phases = [];
  await m.holdLibraryOriginal(intent, async i => phases.push(i.phase));
  assert.deepEqual(phases, ['planned', 'move-pending', 'held']);
  await assert.rejects(fs.stat(file), {code:'ENOENT'});
  assert.equal(await fs.readFile(intent.held, 'utf8'), 'original video');
  await m.restoreHeldLibraryOriginal(intent, async i => phases.push(i.phase));
  assert.deepEqual(phases.slice(-2), ['restore-pending', 'restored']);
  assert.equal(await fs.readFile(file, 'utf8'), 'original video');
  assert.equal(await fs.readFile(intent.held, 'utf8'), 'original video');
}));
test('changed original, cancellation, and occupied restoration hold without destroying bytes', async () => fixture(async ({file, copy}) => {
  const changed = m.planLibraryMove(copy); await fs.writeFile(file, 'changed');
  await assert.rejects(m.holdLibraryOriginal(changed, async () => {}));
  assert.equal(await fs.readFile(file, 'utf8'), 'changed');
  const fresh = {...copy, proof:await m.captureLibraryFile(copy.root,file)};
  const interrupted = m.planLibraryMove(fresh), controller = new AbortController();
  await assert.rejects(m.holdLibraryOriginal(interrupted, async i => { if(i.phase === 'move-pending') controller.abort(); }, controller.signal));
  assert.equal(await fs.readFile(file,'utf8'), 'changed');
  const held = m.planLibraryMove(fresh); await m.holdLibraryOriginal(held, async () => {});
  await fs.writeFile(file, 'foreign');
  await assert.rejects(m.restoreHeldLibraryOriginal(held, async () => {}));
  assert.equal(await fs.readFile(file,'utf8'), 'foreign');
  assert.equal(await fs.readFile(held.held,'utf8'), 'changed');
}));
test('restart after move-pending restores the held inode idempotently', async () => fixture(async ({file, copy}) => {
  const intent = m.planLibraryMove(copy); let durable;
  await assert.rejects(m.holdLibraryOriginal(intent, async i => { durable = structuredClone(i); if(i.phase === 'held') throw Error('simulated save failure'); }));
  durable.phase = 'move-pending';
  await m.restoreHeldLibraryOriginal(durable, async i => { durable = structuredClone(i); });
  await m.restoreHeldLibraryOriginal(durable, async i => { durable = structuredClone(i); });
  assert.equal(await fs.readFile(file,'utf8'),'original video');
}));
async function replacementFixture(fn) {
  const top = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'putio-transaction-')));
  try {
    const library = path.join(top,'library'), sources = path.join(top,'sources'), backupRoot = path.join(top,'backup');
    await Promise.all([fs.mkdir(library),fs.mkdir(sources),fs.mkdir(backupRoot)]);
    const originalPath=path.join(library,'film.mkv'), candidatePath=path.join(sources,'upgrade.mkv');
    await fs.writeFile(originalPath,'original video'); await fs.writeFile(candidatePath,'better video');
    const original={root:library,path:originalPath,proof:await m.captureLibraryFile(library,originalPath)};
    const candidate={root:sources,path:candidatePath,proof:await m.captureLibraryFile(sources,candidatePath)};
    const input={original,candidate,backupRoot,backupKey:'movie-42'};
    await fn({top,library,sources,backupRoot,originalPath,candidatePath,input});
  } finally { await fs.rm(top,{recursive:true,force:true}); }
}
test('transaction replaces and restores verified bytes, preserves backup, NFO, artwork, and occupied backup', async () => replacementFixture(async f => {
  await fs.writeFile(path.join(f.library,'film.nfo'),'metadata'); await fs.writeFile(path.join(f.library,'poster.jpg'),'art');
  const tx=m.planLibraryReplacement(f.input), phases=[];
  await m.replaceLibraryCopy(tx,async x=>phases.push(x.phase));
  assert.equal(tx.phase,'installed'); assert.equal(await fs.readFile(f.originalPath,'utf8'),'better video');
  assert.equal(await fs.readFile(tx.backupPath,'utf8'),'original video');
  const next=m.planLibraryReplacement({...f.input, original:tx.installed});
  await assert.rejects(m.replaceLibraryCopy(next,async()=>{}));
  await m.restoreLibraryCopy(tx,async x=>phases.push(x.phase));
  assert.equal(await fs.readFile(f.originalPath,'utf8'),'original video');
  assert.equal(await fs.readFile(tx.installedHoldPath,'utf8'),'better video');
  assert.equal(await fs.readFile(tx.backupPath,'utf8'),'original video');
  assert.equal(await fs.readFile(path.join(f.library,'film.nfo'),'utf8'),'metadata');
  assert.equal(await fs.readFile(path.join(f.library,'poster.jpg'),'utf8'),'art');
  assert.ok(phases.includes('publish-pending')); assert.ok(phases.includes('restore-publish-pending'));
}));
test('subtitle backup and restore preserve tracks; mismatched containers hold', async () => replacementFixture(async f => {
  await fs.writeFile(path.join(f.library,'film.en.forced.srt'),'old subtitle');
  await fs.writeFile(path.join(f.library,'film.es.idx'),'old index');
  await fs.writeFile(path.join(f.library,'film.es.sub'),'old bitmap');
  const tx=m.planLibraryReplacement(f.input);
  await m.replaceLibraryCopy(tx,async()=>{});
  await assert.rejects(fs.stat(path.join(f.library,'film.en.forced.srt')),{code:'ENOENT'});
  assert.equal(await fs.readFile(tx.sidecars.find(s=>s.source.path.endsWith('.srt')).backupPath,'utf8'),'old subtitle');
  await fs.writeFile(path.join(f.library,'film.en.forced.srt'),'new subtitle');
  await m.restoreLibraryCopy(tx,async()=>{});
  assert.equal(await fs.readFile(path.join(f.library,'film.en.forced.srt'),'utf8'),'old subtitle');
  assert.equal(await fs.readFile(path.join(f.library,'film.es.idx'),'utf8'),'old index');
  assert.equal(await fs.readFile(tx.newSidecars[0].held,'utf8'),'new subtitle');
  const other=path.join(f.sources,'upgrade.mp4'); await fs.writeFile(other,'video');
  assert.throws(()=>m.planLibraryReplacement({...f.input,candidate:{root:f.sources,path:other,proof:f.input.candidate.proof}}));
}));
test('ambiguous companions and unpaired bitmap subtitles hold', async () => replacementFixture(async f=>{
  await fs.writeFile(path.join(f.library,'film.en.sub'),'unpaired');
  await assert.rejects(m.replaceLibraryCopy(m.planLibraryReplacement(f.input),async()=>{}),/Unpaired/);
  await fs.unlink(path.join(f.library,'film.en.sub'));
  await fs.writeFile(path.join(f.library,'film.en.mka'),'audio');
  await assert.rejects(m.replaceLibraryCopy(m.planLibraryReplacement(f.input),async()=>{}),/Ambiguous/);
  assert.equal(await fs.readFile(f.originalPath,'utf8'),'original video');
}));
test('replacement and restore resume at each durable checkpoint', async () => {
  const phases=['backup-directory-ready','holding-directory-ready','backup-ready','candidate-ready','move-pending','held','publish-pending','installed'];
  for(const phase of phases) await replacementFixture(async f => {
    let saved=structuredClone(m.planLibraryReplacement(f.input)), stopped=false;
    await assert.rejects(m.replaceLibraryCopy(structuredClone(saved),async x=>{saved=structuredClone(x);if(x.phase===phase&&!stopped){stopped=true;throw Error('interrupted');}}));
    assert.ok(stopped,phase);
    try { await m.replaceLibraryCopy(saved,async x=>{saved=structuredClone(x);}); }
    catch { assert.equal(await fs.readFile(f.originalPath,'utf8'),'original video'); return; }
    assert.equal(await fs.readFile(f.originalPath,'utf8'),'better video');
    await m.restoreLibraryCopy(saved,async x=>{saved=structuredClone(x);});
    assert.equal(await fs.readFile(f.originalPath,'utf8'),'original video');
  });
  for(const phase of ['restore-pending','installed-held','restore-publish-pending','restored']) await replacementFixture(async f => {
    let saved=m.planLibraryReplacement(f.input),stopped=false;
    await m.replaceLibraryCopy(saved,async x=>{saved=structuredClone(x);});
    await assert.rejects(m.restoreLibraryCopy(structuredClone(saved),async x=>{saved=structuredClone(x);if(x.phase===phase&&!stopped){stopped=true;throw Error('interrupted');}}));
    await m.restoreLibraryCopy(saved,async x=>{saved=structuredClone(x);});
    assert.equal(await fs.readFile(f.originalPath,'utf8'),'original video');
  });
});
test('substituted destination and canceled publication preserve original and candidate', async () => replacementFixture(async f=>{
  let saved=m.planLibraryReplacement(f.input); const controller=new AbortController();
  await assert.rejects(m.replaceLibraryCopy(saved,async x=>{saved=structuredClone(x);if(x.phase==='held')controller.abort();},controller.signal));
  assert.equal(await fs.readFile(f.originalPath,'utf8'),'original video');
  assert.equal(await fs.readFile(f.candidatePath,'utf8'),'better video');
  await fs.writeFile(f.originalPath,'foreign');
  await assert.rejects(m.replaceLibraryCopy(saved,async()=>{}));
  assert.equal(await fs.readFile(f.originalPath,'utf8'),'foreign');
  assert.equal(await fs.readFile(saved.backupPath,'utf8'),'original video');
}));
test('substitution immediately before move returns foreign bytes without publishing candidate', async () => replacementFixture(async f=>{
  const tx=m.planLibraryReplacement(f.input), rename=fs.rename; let raced=false;
  fs.rename=async (from,to)=>{
    if(!raced && from===f.originalPath && to===tx.move.held){
      raced=true; await rename(from,path.join(f.sources,'retained-original.mkv')); await fs.writeFile(from,'foreign');
    }
    return rename(from,to);
  };
  try { await assert.rejects(m.replaceLibraryCopy(tx,async()=>{}),/Moved file differs/); }
  finally { fs.rename=rename; }
  assert.ok(raced); assert.equal(await fs.readFile(f.originalPath,'utf8'),'foreign');
  assert.equal(await fs.readFile(tx.move.held,'utf8'),'foreign');
  assert.equal(await fs.readFile(tx.backupPath,'utf8'),'original video');
}));
test('subtitle move and restore resume after each recorded sidecar boundary',async()=>{
 for(const stage of ['backed-up','move-pending','held']) await replacementFixture(async f=>{
  await fs.writeFile(path.join(f.library,'film.en.srt'),'old subtitle');
  let saved=m.planLibraryReplacement(f.input),stopped=false;
  await assert.rejects(m.replaceLibraryCopy(structuredClone(saved),async x=>{
    saved=structuredClone(x);
    if(x.phase==='candidate-ready' && x.sidecars?.[0]?.phase===stage && !stopped){stopped=true;throw Error('stop');}
  }));
  assert.ok(stopped,stage);
  await m.replaceLibraryCopy(saved,async x=>{saved=structuredClone(x);});
  assert.equal(await fs.readFile(f.originalPath,'utf8'),'better video');
  await assert.rejects(fs.stat(path.join(f.library,'film.en.srt')),{code:'ENOENT'});
  assert.equal(await fs.readFile(saved.sidecars[0].backupPath,'utf8'),'old subtitle');
 });
 for(const stage of ['move-pending','held']) await replacementFixture(async f=>{
  await fs.writeFile(path.join(f.library,'film.en.srt'),'old subtitle');
  let saved=m.planLibraryReplacement(f.input),stopped=false;
  await m.replaceLibraryCopy(saved,async x=>{saved=structuredClone(x);});
  await fs.writeFile(path.join(f.library,'film.en.srt'),'new subtitle');
  await assert.rejects(m.restoreLibraryCopy(structuredClone(saved),async x=>{
    saved=structuredClone(x);
    if(x.phase==='installed' && x.newSidecars?.[0]?.phase===stage && !stopped){stopped=true;throw Error('stop');}
  }));
  assert.ok(stopped,stage);
  await m.restoreLibraryCopy(saved,async x=>{saved=structuredClone(x);});
  assert.equal(await fs.readFile(path.join(f.library,'film.en.srt'),'utf8'),'old subtitle');
  assert.equal(await fs.readFile(saved.newSidecars[0].held,'utf8'),'new subtitle');
 });
 for(const stage of ['restore-pending','restored']) await replacementFixture(async f=>{
  await fs.writeFile(path.join(f.library,'film.en.srt'),'old subtitle');
  let saved=m.planLibraryReplacement(f.input),stopped=false;
  await m.replaceLibraryCopy(saved,async x=>{saved=structuredClone(x);});
  await assert.rejects(m.restoreLibraryCopy(structuredClone(saved),async x=>{
    saved=structuredClone(x);
    if(x.phase==='restore-publish-pending' && x.sidecars?.[0]?.phase===stage && !stopped){stopped=true;throw Error('stop');}
  }));
  assert.ok(stopped,stage);
  await m.restoreLibraryCopy(saved,async x=>{saved=structuredClone(x);});
  assert.equal(await fs.readFile(f.originalPath,'utf8'),'original video');
  assert.equal(await fs.readFile(path.join(f.library,'film.en.srt'),'utf8'),'old subtitle');
 });
});
test('subtitle substituted immediately before move is returned and backup remains intact',async()=>replacementFixture(async f=>{
 const subtitle=path.join(f.library,'film.en.srt'); await fs.writeFile(subtitle,'old subtitle');
 const tx=m.planLibraryReplacement(f.input),rename=fs.rename; let raced=false;
 fs.rename=async(from,to)=>{
  if(!raced && from===subtitle){raced=true;await rename(from,path.join(f.sources,'old-subtitle.srt'));await fs.writeFile(from,'foreign subtitle');}
  return rename(from,to);
 };
 try{await assert.rejects(m.replaceLibraryCopy(tx,async()=>{}),/Moved subtitle changed/);}finally{fs.rename=rename;}
 assert.ok(raced); assert.equal(await fs.readFile(subtitle,'utf8'),'foreign subtitle');
 assert.equal(await fs.readFile(tx.sidecars[0].backupPath,'utf8'),'old subtitle');
 assert.equal(await fs.readFile(f.originalPath,'utf8'),'original video');
}));
