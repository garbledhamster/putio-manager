const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createCleanupReceipt, cleanupSnapshot, LibraryVersionCleanup } = require(path.join(process.env.PUTIO_TEST_DIST || '../dist', 'core/library-version-cleanup'));
const week = 7 * 24 * 60 * 60 * 1000;
const file = () => ({id:'42', parentId:'1', name:'private.mkv', size:5, isFolder:false, isShared:false, contentType:'video', sha1:'a'.repeat(40)});
const retained = {path:'/private/path',root:'/private',proof:{dev:'1',ino:'2',length:5,sha256:'a'.repeat(64),sha1:'a'.repeat(40)}};
function setup() {
  let account = 'account', remote = file(), local = true, allowed = true, failDelete = false, deletes = [], saved = [];
  const deps = {getAccount:async()=>account, getFile:async()=>remote, verifyLocal:async()=>local, allowed:async()=>allowed,
    persist:async r=>saved.push(structuredClone(r)), deleteFile:async id=>{deletes.push(id); if(failDelete) throw Error('timeout');}};
  return {deps, engine:new LibraryVersionCleanup(deps), receipt:createCleanupReceipt(account,remote,retained,1000,'duplicate'),
    setAccount:v=>account=v,setFile:v=>remote=v,setLocal:v=>local=v,setAllowed:v=>allowed=v,setFail:v=>failDelete=v,deletes,saved};
}
test('seven elapsed days, concurrent stale scans, persisted intent and redacted snapshot', async()=>{
 const x=setup(); assert.equal((await x.engine.process(x.receipt,1000+week-1)).state,'pending'); assert.equal(x.deletes.length,0);
 const [a,b]=await Promise.all([x.engine.process(x.receipt,1000+week),x.engine.process(x.receipt,1000+week)]);
 assert.equal(a.state,'removed'); assert.equal(b.state,'removed'); assert.deepEqual(x.deletes,['42']); assert.equal(x.saved[0].state,'in-flight');
 assert.deepEqual(cleanupSnapshot(a),{state:'removed',dueAt:1000+week});
});
test('keep persists and stale scans cannot dispatch',async()=>{
 const x=setup(); const kept=await x.engine.keep(x.receipt); assert.equal(kept.state,'canceled');
 assert.equal((await x.engine.process(x.receipt,1000+week)).state,'canceled'); assert.equal(x.deletes.length,0);
});
test('restart retains original deadline and resumes overdue',async()=>{
 const x=setup(); const restored=structuredClone(x.receipt); const restarted=new LibraryVersionCleanup(x.deps);
 assert.equal(restored.dueAt,1000+week); assert.equal((await restarted.process(restored,1000+week+100)).state,'removed');
});
test('hold unsafe, changed, shared, unavailable, paused and wrong-account evidence',async()=>{
 for(const modify of [x=>x.setAccount('other'),x=>x.setFile({...file(),isShared:true}),x=>x.setFile({...file(),sha1:'b'.repeat(40)}),x=>x.setFile(null),x=>x.setLocal(false),x=>x.setAllowed(false)]) {
  const x=setup(); modify(x); assert.equal((await x.engine.process(x.receipt,1000+week)).state,'held'); assert.equal(x.deletes.length,0);
 }
 for(const source of [{...file(),isFolder:true},{...file(),isShared:undefined},{...file(),sha1:undefined},{...file(),sha1:'not-a-digest'}])
  assert.equal(createCleanupReceipt('account',source,retained,1000,'duplicate').state,'held');
});
test('fallback identity requires valid timestamp and CRC with source ID and size',async()=>{
 const source={...file(),sha1:undefined,crc32:'12345678',updatedAt:'2026-01-01T00:00:00Z'};
 assert.equal(createCleanupReceipt('account',source,retained,0,'tie').state,'pending');
 assert.equal(createCleanupReceipt('account',{...source,updatedAt:'bad'},retained,0,'tie').state,'held');
});
test('timeout is reconciled on the exact account and never blindly retried',async()=>{
 const x=setup(); x.setFail(true); const unknown=await x.engine.process(x.receipt,1000+week); assert.equal(unknown.state,'in-flight');
 let restarted=new LibraryVersionCleanup(x.deps); assert.equal((await restarted.process(unknown,1000+week)).state,'in-flight'); assert.equal(x.deletes.length,1);
 x.setFile(null); x.setAccount('other'); assert.equal((await restarted.process(unknown,1000+week)).state,'in-flight');
 x.setAccount('account'); restarted=new LibraryVersionCleanup(x.deps); assert.equal((await restarted.process(unknown,1000+week)).state,'removed'); assert.equal(x.deletes.length,1);
});

test('keep arriving during local verification cancels before dispatch',async()=>{
 const x=setup(); let started, release;
 const entered=new Promise(resolve=>started=resolve), gate=new Promise(resolve=>release=resolve);
 x.deps.verifyLocal=async()=>{started(); await gate; return true;};
 const processing=x.engine.process(x.receipt,1000+week); await entered;
 const keeping=x.engine.keep(x.receipt); release();
 assert.equal((await processing).state,'canceled'); assert.equal((await keeping).state,'canceled');
 assert.equal(x.deletes.length,0); assert.equal(x.saved.at(-1).state,'canceled');
});
test('keep arriving after persisted intent but before dispatch cancels safely',async()=>{
 const x=setup(); let started, release, checks=0;
 const entered=new Promise(resolve=>started=resolve), gate=new Promise(resolve=>release=resolve);
 x.deps.allowed=async()=>{if (++checks===3) {started(); await gate;} return true;};
 const processing=x.engine.process(x.receipt,1000+week); await entered;
 const keeping=x.engine.keep(x.receipt); release();
 assert.equal((await processing).state,'canceled'); assert.equal((await keeping).state,'canceled');
 assert.equal(x.deletes.length,0); assert.deepEqual(x.saved.map(r=>r.state),['in-flight','canceled']);
});
test('keep after dispatch does not falsely claim cancellation',async()=>{
 const x=setup(); let started, release;
 const entered=new Promise(resolve=>started=resolve), gate=new Promise(resolve=>release=resolve);
 x.deps.deleteFile=async id=>{x.deletes.push(id); started(); await gate; throw Error('unknown');};
 const processing=x.engine.process(x.receipt,1000+week); await entered;
 const keeping=x.engine.keep(x.receipt); release();
 assert.equal((await processing).state,'in-flight'); assert.equal((await keeping).state,'in-flight');
 assert.deepEqual(x.deletes,['42']);
});

test('a cloud change during the local recheck holds removal before dispatch', async () => {
  const fixture = setup();
  fixture.deps.verifyLocal = async () => {
    fixture.setFile({ ...file(), sha1: 'b'.repeat(40) });
    return true;
  };
  const result = await fixture.engine.process(fixture.receipt, 1000 + week);
  assert.equal(result.state, 'held');
  assert.deepEqual(fixture.deletes, []);
});
