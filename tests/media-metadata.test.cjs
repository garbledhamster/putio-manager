const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { searchMedia, planMedia, isMediaVideo } = require('../dist/core/media-metadata');
const movie = (id, title, date) => ({ id, title, release_date: date });
function provider(results, episode = { season_number: 1, episode_number: 2, name: 'The Pier' }) {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    return Response.json(url.includes('/episode/') ? episode : { results });
  };
  return { fetcher, calls };
}
test('matches one exact title and year, while remakes and uncertain editions require review', async () => {
  const p = provider([movie(5, 'Harbor Signal', '2024-01-01'), movie(6, 'Harbor Signal', '1999-01-01')]);
  const found = await searchMedia('Harbor.Signal.2024.1080p.mkv', 'test', p.fetcher);
  assert.equal(found.recommended, 0);
  assert.equal(found.identities.length, 2);
  assert.equal(p.calls[0].options.headers.Authorization, 'Bearer test');
  assert.equal((await searchMedia('Harbor.Signal.1080p.mkv', 'test', p.fetcher)).recommended, undefined);
  assert.equal((await searchMedia('Harbor.Signal.2024.Extended.1080p.mkv', 'test', p.fetcher)).recommended, undefined);
  assert.equal((await searchMedia('Harbor.Signal.2024.1080p.mkv', 'test', provider([movie(5,'Harbor Signal','2024-01-01'),movie(7,'Harbor Signal','2024-02-01')]).fetcher)).recommended, undefined);
  assert.equal((await searchMedia('Harbor.Signal.2024.[tmdbid-99].mkv', 'test', p.fetcher)).recommended, undefined);
});
test('episode lookup validates exact mapping and title, and packs stay in review', async () => {
  const p = provider([{ id: 8, name: 'Harbor Show', first_air_date: '2020-01-01' }]);
  const found = await searchMedia('Harbor.Show.S01E02.The.Pier.1080p.mkv', 'test', p.fetcher);
  assert.equal(found.recommended, 0);
  assert.deepEqual(found.identities[0], { kind: 'episode', title: 'Harbor Show', year: 2020, tmdbId: 8, season: 1, episode: 2, episodeTitle: 'The Pier' });
  assert.equal((await searchMedia('Harbor.Show.S01E02.Other.Title.1080p.mkv', 'test', p.fetcher)).recommended, undefined);
  assert.equal((await searchMedia('Harbor.Show.S01E02-E03.1080p.mkv', 'test', p.fetcher)).recommended, undefined);
  assert.deepEqual((await searchMedia('Harbor.Show.S01E02.mkv', 'test', provider([{ id: 8, name: 'Harbor Show' }], { season_number: 1, episode_number: 3, name: 'Wrong' }).fetcher)).identities, []);
});
test('guards unsupported items, response failures and bounds results', async () => {
  const p = provider(Array.from({length: 12}, (_, i) => movie(i + 1, 'Harbor', '2024-01-01')));
  assert.equal(isMediaVideo('clip.MKV'), true);
  assert.equal(isMediaVideo('archive.zip'), false);
  assert.deepEqual(await searchMedia('archive.zip', 'test', p.fetcher), { identities: [] });
  assert.equal((await searchMedia('Harbor.2024.mkv', 'test', p.fetcher)).identities.length, 5);
  await assert.rejects(searchMedia('Harbor.2024.mkv', 'test', async () => ({ok:false})), /Metadata provider request failed/);
});
test('plans escaped movie NFO and preserves extension without rewriting media', () => {
  const plan = planMedia('/library', 'release.MKV', {kind:'movie', title:'North & <Harbor>', year:2024, tmdbId:42, imdbId:'tt1234'});
  assert.equal(plan.destination, path.join('/library','North & Harbor (2024) [tmdbid-42]','North & Harbor (2024) [tmdbid-42].MKV'));
  assert.match(plan.nfo[0].contents, /North &amp; &lt;Harbor&gt;/);
  assert.match(plan.nfo[0].contents, /<tmdbid>42<\/tmdbid>/);
  assert.match(plan.nfo[0].contents, /<imdbid>tt1234<\/imdbid>/);
});
test('plans shared show metadata and per-episode NFO in canonical season', () => {
  const identity = {kind:'episode', title:'Harbor', year:2020, tmdbId:8, season:1, episode:2, episodeTitle:'The Pier'};
  const plan = planMedia('/library', 'release.mp4', identity);
  assert.equal(plan.destination, path.join('/library','Harbor (2020) [tmdbid-8]','Season 01','Harbor S01E02 - The Pier.mp4'));
  assert.equal(plan.nfo[0].path, path.join('/library','Harbor (2020) [tmdbid-8]','tvshow.nfo'));
  assert.match(plan.nfo[1].contents, /<season>1<\/season>\s+<episode>2<\/episode>/);
  const other = planMedia('/library','other.mp4',{...identity,episode:3});
  assert.equal(other.nfo[0].path,plan.nfo[0].path);
});
test('rejects unsafe or invalid identities before creating paths', () => {
  assert.throws(() => planMedia('/library','a.mkv',{kind:'movie',title:'CON',tmdbId:1}));
  assert.throws(() => planMedia('/library','a.zip',{kind:'movie',title:'Movie',tmdbId:1}));
  assert.throws(() => planMedia('/library','a.mkv',{kind:'movie',title:'Movie',tmdbId:0}));
  assert.throws(() => planMedia('/library','a.mkv',{kind:'episode',title:'Show',tmdbId:1,season:1,episode:0}));
});

test('verifies explicit provider IDs and rejects conflicts', async () => {
  const fetcher = async url => {
    if (url.includes('/find/')) return Response.json({ movie_results: [movie(12, 'Harbor', '2024-01-01')] });
    if (url.includes('/movie/12')) return Response.json(movie(12, 'Harbor', '2024-01-01'));
    return Response.json({ results: [movie(12, 'Harbor', '2024-01-01')] });
  };
  const byId = await searchMedia('Harbor.[tmdbid-12].mkv', 'test', fetcher);
  assert.equal(byId.recommended, 0);
  const byImdb = await searchMedia('Harbor.[imdbid-tt12345].mkv', 'test', fetcher);
  assert.equal(byImdb.recommended, 0);
  assert.equal(byImdb.identities[0].imdbId, 'tt12345');
  const conflict = await searchMedia('Harbor.[tmdbid-13].[imdbid-tt12345].mkv', 'test', fetcher);
  assert.equal(conflict.recommended, undefined);
});

test('caps streamed response bytes and cancels oversize bodies', async () => {
  let canceled = false;
  const response = new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(600000)); }, cancel() { canceled = true; } }));
  await assert.rejects(searchMedia('Harbor.2024.mkv', 'test', async () => response), /too large/);
  assert.equal(canceled, true);
});
test('caller abort interrupts a transport and a body that ignore its signal', async () => {
  for (const body of [false, true]) {
    const controller = new AbortController();
    let canceled = false;
    const fetcher = body ? async () => new Response(new ReadableStream({ pull() { return new Promise(() => {}); }, cancel() { canceled = true; } })) : async () => new Promise(() => {});
    const result = searchMedia('Harbor.2024.mkv', 'test', fetcher, controller.signal);
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(result, /timed out or was canceled/);
    if (body) assert.equal(canceled, true);
  }
});
test('one lookup signal covers search and episode body', async () => {
  const controller = new AbortController();
  const signals = [];
  let canceled = false;
  const fetcher = async (url, options) => {
    signals.push(options.signal);
    if (!url.includes('/episode/')) return Response.json({results:[{id:8,name:'Harbor Show'}]});
    return new Response(new ReadableStream({pull() { return new Promise(() => {}); }, cancel() { canceled = true; }}));
  };
  const result = searchMedia('Harbor.Show.S01E02.mkv', 'test', fetcher, controller.signal);
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(result, /timed out or was canceled/);
  assert.equal(signals.length, 2);
  assert.equal(signals[0], signals[1]);
  assert.equal(canceled, true);
});
