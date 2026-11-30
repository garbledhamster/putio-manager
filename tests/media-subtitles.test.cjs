const {test}=require('node:test'); const assert=require('node:assert/strict'); const fs=require('node:fs/promises'); const os=require('node:os'); const path=require('node:path');
const {collectSubtitles}=require('../dist/core/media-subtitles');
const srt=n=>Buffer.from(`1\n00:00:01,000 --> 00:00:02,000\nHarbor signal ${n}\n`);
const item=(id,opts={})=>({attributes:{language:'en',foreign_parts_only:false,hearing_impaired:false,moviehash_match:false,release:'Harbor.Signal.2026.1080p',feature_details:{tmdb_id:42},files:[{file_id:id}],...opts}});
test('fingerprint priority, failure fallback, content deduplication and restart cap',async()=>{
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'subtitle-fixture-'))); try {
  const videoPath=path.join(root,'Harbor Signal.mkv'); await fs.writeFile(videoPath,Buffer.alloc(131072,1));
  await fs.writeFile(path.join(root,'Harbor Signal.en.user.srt'),srt('duplicate'));
  const attempts=[], urls=[]; let search=0;
  const fetcher=async (url,init)=>{ urls.push([String(url),init]); if(String(url).includes('/subtitles?')) {search++; return Response.json({data:[item(9,{foreign_parts_only:true}),item(8,{release:'Other.Cut'}),item(1),item(2,{moviehash_match:true}),item(3),item(4,{hearing_impaired:true}),item(5),item(1)]});}
   if(String(url).endsWith('/download')){const id=JSON.parse(init.body).file_id;attempts.push(id);if(id===2)return new Response('',{status:500});return Response.json({link:`https://dl.opensubtitles.com/${id}`});}
   const id=Number(String(url).split('/').pop()); return new Response(id===1?srt('duplicate'):id===3?Buffer.from('malformed'):srt(id)); };
  const input={videoPath,root,originalName:'Harbor.Signal.2026.1080p.mkv',identity:{kind:'movie',title:'Harbor Signal',year:2026,tmdbId:42},languages:['en'],apiKey:'secret',fetcher};
  const first=await collectSubtitles(input); assert.equal(first.en.saved,2); assert.equal(first.en.status,'partial'); assert.deepEqual(attempts,[2,1,3,4,5]);
  assert.ok(urls[0][0].includes('moviehash=4040404040424000')); assert.equal(search,2);
  const files=await fs.readdir(root); const sdh=files.find(f=>f.includes('.sdh.')); assert.ok(sdh); assert.deepEqual(await fs.readFile(path.join(root,sdh)),srt(4));
  for(const [url,init] of urls.filter(([u])=>u.includes('dl.opensubtitles.com'))) assert.equal(init.headers['Api-Key'],undefined);
  attempts.length=0; const second=await collectSubtitles(input); assert.equal(second.en.saved,2); assert.ok(!attempts.includes(4)); assert.ok(!attempts.includes(5));
 } finally {await fs.rm(root,{recursive:true,force:true});}
});
test('unsafe provider URL, quota and identity conflict are controlled independently',async()=>{
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'subtitle-fixture-')));try{
  const videoPath=path.join(root,'episode.mkv');await fs.writeFile(videoPath,Buffer.alloc(131072));let external=0;
  const fetcher=async(url,init)=>{if(String(url).includes('/subtitles?')){const lang=new URL(url).searchParams.get('languages'); if(lang==='es')return new Response('',{status:429});return Response.json({data:[item(7,{feature_details:{tmdb_id:42,season_number:1,episode_number:3},release:'Harbor.S01E02.1080p'}),item(8,{feature_details:{tmdb_id:42,season_number:1,episode_number:2},release:'Harbor.S01E02.1080p'})]});} if(String(url).endsWith('/download'))return Response.json({link:'https://evil.example/payload'});external++;return new Response(srt('x'));};
  const r=await collectSubtitles({videoPath,root,originalName:'Harbor.S01E02.1080p.mkv',identity:{kind:'episode',title:'Harbor',tmdbId:42,season:1,episode:2},languages:['en','es'],apiKey:'secret',fetcher});assert.equal(r.en.saved,0);assert.match(r.es.message,/limit/);assert.equal(external,0);
 }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('three distinct tracks remain capped after restart and never replace existing companions',async()=>{
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'subtitle-cap-')));try{
  const videoPath=path.join(root,'Harbor Signal.mkv'); await fs.writeFile(videoPath,Buffer.alloc(131072)); const companion=path.join(root,'Harbor Signal.en.srt'); await fs.writeFile(companion,srt('owned'));
  let requests=0; const fetcher=async(url,init)=>{requests++;if(String(url).includes('/subtitles?'))return Response.json({data:[item(1),item(2),item(3),item(4)]});if(String(url).endsWith('/download'))return Response.json({link:`https://dl.opensubtitles.com/${JSON.parse(init.body).file_id}`});return new Response(srt(String(url).split('/').pop()));};
  const input={videoPath,root,originalName:'Harbor.Signal.2026.1080p.mkv',identity:{kind:'movie',title:'Harbor Signal',tmdbId:42},languages:['en'],apiKey:'secret',fetcher};
  assert.equal((await collectSubtitles(input)).en.saved,3);assert.deepEqual(await fs.readFile(companion),srt('owned'));const before=requests;assert.equal((await collectSubtitles(input)).en.status,'complete');assert.equal(requests,before);
 }finally{await fs.rm(root,{recursive:true,force:true});}
});

test('uses the provider’s parent-series search fields and exact regional language', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'subtitle-episode-query-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const videoPath = path.join(root, 'Harbor S01E02.mkv');
  await fs.writeFile(videoPath, Buffer.alloc(131072));
  const attempts = [];
  const fetcher = async (value, init) => {
    const url = new URL(value);
    if (url.pathname.endsWith('/subtitles')) {
      const ordered = [...url.searchParams.keys()];
      assert.deepEqual(ordered, [...ordered].sort());
      assert.equal(url.searchParams.get('parent_tmdb_id'), '42');
      assert.equal(url.searchParams.get('tmdb_id'), null);
      assert.equal(url.searchParams.get('season_number'), '1');
      assert.equal(url.searchParams.get('episode_number'), '2');
      assert.equal(url.searchParams.get('languages'), 'pt-BR');
      if (url.searchParams.has('moviehash')) assert.equal(url.searchParams.get('moviehash_match'), 'only');
      return Response.json({ data: [
        item(7, { language: 'pt-BR', moviehash_match: true, feature_details: { parent_tmdb_id: 42, tmdb_id: 999, season_number: 1, episode_number: 2 } }),
        item(8, { language: 'pt-BR', moviehash_match: true, feature_details: { parent_tmdb_id: 42, tmdb_id: 84, season_number: 1, episode_number: 2 } }),
      ] });
    }
    if (url.pathname.endsWith('/download')) {
      const payload = JSON.parse(init.body);
      assert.deepEqual(payload, { file_id: 8 });
      attempts.push(payload.file_id);
      return Response.json({ link: 'https://dl.opensubtitles.com/8' });
    }
    return new Response(srt(8));
  };
  const result = await collectSubtitles({
    videoPath, root, originalName: 'Harbor.S01E02.mkv', apiKey: 'fixture', fetcher,
    identity: { kind: 'episode', title: 'Harbor', tmdbId: 42, episodeTmdbId: 84, season: 1, episode: 2 },
    languages: ['pt-br'],
  });
  assert.deepEqual(attempts, [8]);
  assert.equal(result['pt-br'].saved, 1);
  assert.deepEqual(await fs.readFile(path.join(root, 'Harbor S01E02.pt-br.os-8.srt')), srt(8));
});
