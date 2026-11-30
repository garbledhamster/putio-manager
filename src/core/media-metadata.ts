import path from "node:path";
import type { MediaIdentity } from "../media";

const videoExtensions = new Set([".mkv", ".mp4", ".m4v", ".avi", ".mov", ".wmv", ".webm", ".ts", ".m2ts", ".mpg", ".mpeg"]);
export function isMediaVideo(name: string): boolean {
  return videoExtensions.has(path.extname(name).toLowerCase());
}

const normalize = (value: string): string => value.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
const yearOf = (value: unknown): number | undefined => typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) ? Number(value.slice(0, 4)) : undefined;
const positiveId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const validTitle = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 300 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(value);
const reviewEvidence = /(?:\b(?:extended|unrated|remastered|remaster|director(?:s|'s)?[ ._-]*cut|theatrical|uncut|special[ ._-]*edition|collection|complete|pack|proper|repack)\b|\bS\d{1,2}E\d{1,3}(?:[ ._-]*E\d{1,3}|[ ._-]*-[ ._-]*(?:S\d{1,2})?E?\d{1,3})|\bS\d{1,2}[ ._-]*-[ ._-]*S?\d{1,2}\b)/i;
const releaseNoise = /\b(?:2160p|1080p|720p|480p|4k|uhd|bluray|blu[ ._-]*ray|web[ ._-]*(?:dl|rip)|hdtv|dvdrip|x264|x265|h[ ._-]*264|h[ ._-]*265|hevc|av1|aac|dts|ddp?\d?|atmos|hdr|dv|10bit|8bit)\b/i;

interface Release { title: string; year?: number; season?: number; episode?: number; episodeText?: string; review: boolean; tmdbIds: number[]; imdbIds: string[] }
function parseRelease(name: string): Release {
  const raw = path.basename(name, path.extname(name));
  const tmdbIds = [...raw.matchAll(/[\[({]tmdb(?:id)?[-=: ](\d+)[\])}]/gi)].map(m => Number(m[1]));
  const imdbIds = [...raw.matchAll(/[\[({]imdb(?:id)?[-=: ](tt\d+)[\])}]/gi)].map(m => m[1].toLowerCase());
  const clean = raw.replace(/[\[({](?:tmdb|imdb)(?:id)?[-=: ][^\])}]+[\])}]/gi, " ");
  const ep = /\bS(\d{1,2})E(\d{1,3})\b/i.exec(clean);
  const yr = /(?:^|[ ._\-(])((?:19|20)\d{2})(?=$|[ ._\-)])/.exec(ep ? clean.slice(0, ep.index) : clean);
  const stop = yr?.index ?? ep?.index ?? releaseNoise.exec(clean)?.index ?? clean.length;
  const title = clean.slice(0, stop).replace(/[._]+/g, " ").replace(/[\s\-()[\]{}]+$/g, "").trim();
  let episodeText: string | undefined;
  if (ep) {
    let rest = clean.slice(ep.index + ep[0].length).replace(/^[ ._\-]+/, "");
    const noise = releaseNoise.exec(rest);
    if (noise) rest = rest.slice(0, noise.index);
    rest = rest.replace(/[._]+/g, " ").replace(/[\s\-()[\]{}]+$/g, "").trim();
    if (rest) episodeText = rest;
  }
  return { title, year: yr ? Number(yr[1]) : undefined, season: ep ? Number(ep[1]) : undefined, episode: ep ? Number(ep[2]) : undefined, episodeText, review: reviewEvidence.test(clean), tmdbIds, imdbIds };
}

const MAX_METADATA_BYTES = 1024 * 1024;

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error("Metadata lookup timed out or was canceled")); return; }
    const abort = () => reject(new Error("Metadata lookup timed out or was canceled"));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(value => { signal.removeEventListener("abort", abort); resolve(value); }, error => { signal.removeEventListener("abort", abort); reject(error); });
  });
}

async function request(fetcher: typeof fetch, endpoint: string, token: string, signal: AbortSignal, allowMissing = false): Promise<unknown> {
  // Race explicitly: a custom transport or body stream may ignore AbortSignal.
  if (signal.aborted) throw new Error("Metadata lookup timed out or was canceled");
  const pending = fetcher(`https://api.themoviedb.org/3${endpoint}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal, redirect: "error" });
  void pending.then(response => { if (signal.aborted) void response.body?.cancel().catch(() => {}); }, () => {});
  const response = await withAbort(pending, signal);
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (allowMissing && response.status === 404) return {};
    throw new Error("Metadata provider request failed");
  }
  const length = response.headers?.get("content-length");
  if (length && /^\d+$/.test(length) && Number(length) > MAX_METADATA_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Metadata provider response is too large");
  }
  if (!response.body) throw new Error("Metadata provider returned invalid data");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0, complete = false;
  try {
    while (true) {
      const part = await withAbort(reader.read(), signal);
      if (part.done) { complete = true; break; }
      size += part.value.byteLength;
      if (size > MAX_METADATA_BYTES) throw new Error("Metadata provider response is too large");
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw new Error("Metadata provider returned invalid data"); }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    else reader.releaseLock();
  }
}
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Search is bounded to one result page and at most five episode lookups. Only a unique, corroborated candidate is recommended. */
export async function searchMedia(name: string, token: string, fetcher: typeof fetch, signal?: AbortSignal): Promise<{ identities: MediaIdentity[]; recommended?: number }> {
  if (!isMediaVideo(name) || !token.trim()) return { identities: [] };
  const release = parseRelease(name);
  if (!release.title || release.title.length > 200) return { identities: [] };
  // One deadline covers every request and body read in this search.
  const budget = signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000);
  const television = release.season !== undefined && release.episode !== undefined;
  const endpoint = television ? "tv" : "movie";
  const params = new URLSearchParams({ query: release.title, page: "1", include_adult: "false" });
  const payload = object(await request(fetcher, `/search/${endpoint}?${params}`, token, budget));
  const results: unknown[] = Array.isArray(payload.results) ? payload.results.slice(0, 5) : [];
  // Explicit IDs are verified with TMDB instead of trusting the filename itself.
  let verifiedTmdb: number | undefined;
  let verifiedImdb: string | undefined;
  if (release.tmdbIds.length === 1 && positiveId(release.tmdbIds[0])) {
    const detail = object(await request(fetcher, `/${endpoint}/${release.tmdbIds[0]}`, token, budget, true));
    if (detail.id === release.tmdbIds[0]) {
      verifiedTmdb = release.tmdbIds[0];
      if (!results.some(value => object(value).id === detail.id)) results.unshift(detail);
    }
  }
  if (release.imdbIds.length === 1) {
    const found = object(await request(fetcher, `/find/${release.imdbIds[0]}?external_source=imdb_id`, token, budget));
    const idResults = found[television ? "tv_results" : "movie_results"];
    if (Array.isArray(idResults) && idResults.length === 1 && positiveId(object(idResults[0]).id)) {
      const foundId = object(idResults[0]).id as number;
      if (verifiedTmdb === undefined || verifiedTmdb === foundId) {
        verifiedTmdb = foundId;
        verifiedImdb = release.imdbIds[0];
        if (!results.some(value => object(value).id === foundId)) results.unshift(idResults[0]);
      }
    }
  }
  const identities: MediaIdentity[] = [];
  const matches: number[] = [];
  for (const raw of results.slice(0, 5)) {
    const item = object(raw);
    const title = television ? item.name : item.title;
    const year = yearOf(television ? item.first_air_date : item.release_date);
    if (!positiveId(item.id) || !validTitle(title)) continue;
    let episodeTitle: string | undefined;
    let episodeTmdbId: number | undefined;
    if (television) {
      const episode = object(await request(fetcher, `/tv/${item.id}/season/${release.season}/episode/${release.episode}`, token, budget, true));
      if (episode.season_number !== release.season || episode.episode_number !== release.episode || !validTitle(episode.name)) continue;
      episodeTitle = episode.name;
      if (positiveId(episode.id)) episodeTmdbId = episode.id;
    }
    const identity: MediaIdentity = { kind: television ? "episode" : "movie", title, ...(year ? { year } : {}), tmdbId: item.id, ...(verifiedImdb && item.id === verifiedTmdb ? { imdbId: verifiedImdb } : {}), ...(television ? { season: release.season, episode: release.episode, episodeTitle, ...(episodeTmdbId ? { episodeTmdbId } : {}) } : {}) };
    const index = identities.push(identity) - 1;
    const idsPresent = release.tmdbIds.length > 0 || release.imdbIds.length > 0;
    const idsAgree = !idsPresent || (release.tmdbIds.length <= 1 && release.imdbIds.length <= 1 && verifiedTmdb === item.id && (release.tmdbIds.length === 0 || release.tmdbIds[0] === item.id) && (release.imdbIds.length === 0 || verifiedImdb === release.imdbIds[0]));
    const titleAgrees = normalize(title) === normalize(release.title);
    const yearAgrees = release.year !== undefined && year === release.year;
    const episodeAgrees = !release.episodeText || normalize(release.episodeText) === normalize(episodeTitle ?? "");
    if (!release.review && idsAgree && titleAgrees && episodeAgrees && (television ? (!release.year || yearAgrees) : (yearAgrees || (!release.year && idsPresent && idsAgree)))) matches.push(index);
  }
  return matches.length === 1 ? { identities, recommended: matches[0] } : { identities };
}

function component(value: string): string {
  const safe = value.normalize("NFC").replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/g, "");
  if (!safe || safe === "." || safe === ".." || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe) || safe.length > 180) throw new Error("Invalid media name");
  return safe;
}
const xml = (value: string | number): string => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
const tag = (name: string, value: string | number): string => `  <${name}>${xml(value)}</${name}>\n`;
function ids(identity: MediaIdentity): string {
  return tag("tmdbid", identity.tmdbId) + (identity.imdbId ? tag("imdbid", identity.imdbId) : "");
}
function nfo(root: string, fields: string): string { return `<?xml version="1.0" encoding="UTF-8"?>\n<${root}>\n${fields}</${root}>\n`; }

/** Returns a plan only. The caller owns allowed-root, collision and publication guards. */
export function planMedia(base: string, originalName: string, identity: MediaIdentity): { destination: string; nfo: { path: string; contents: string }[] } {
  const ext = path.extname(originalName);
  if (!isMediaVideo(originalName) || !positiveId(identity.tmdbId) || !validTitle(identity.title) || (identity.year !== undefined && (!Number.isInteger(identity.year) || identity.year < 1800 || identity.year > 9999)) || (identity.imdbId !== undefined && !/^tt\d+$/.test(identity.imdbId))) throw new Error("Invalid media identity");
  const title = component(identity.title);
  const series = component(`${title}${identity.year ? ` (${identity.year})` : ""} [tmdbid-${identity.tmdbId}]`);
  const directory = path.join(base, series);
  const common = tag("title", identity.title) + (identity.year ? tag("year", identity.year) : "") + ids(identity);
  if (identity.kind === "movie") {
    return { destination: path.join(directory, `${series}${ext}`), nfo: [{ path: path.join(directory, `${series}.nfo`), contents: nfo("movie", common) }] };
  }
  if (identity.kind !== "episode" || !Number.isInteger(identity.season) || identity.season! < 0 || identity.season! > 999 || !Number.isInteger(identity.episode) || identity.episode! < 1 || identity.episode! > 999 || (identity.episodeTitle !== undefined && !validTitle(identity.episodeTitle))) throw new Error("Invalid episode identity");
  const season = String(identity.season).padStart(2, "0"), episode = String(identity.episode).padStart(2, "0");
  const episodeName = component(`${title} S${season}E${episode}${identity.episodeTitle ? ` - ${component(identity.episodeTitle)}` : ""}`);
  const episodeDirectory = path.join(directory, `Season ${season}`);
  const episodeFields = tag("title", identity.episodeTitle || `${identity.title} S${season}E${episode}`) + tag("showtitle", identity.title) + tag("season", identity.season!) + tag("episode", identity.episode!) +
    (positiveId(identity.episodeTmdbId) ? tag("tmdbid", identity.episodeTmdbId) : "");
  return { destination: path.join(episodeDirectory, `${episodeName}${ext}`), nfo: [{ path: path.join(directory, "tvshow.nfo"), contents: nfo("tvshow", common) }, { path: path.join(episodeDirectory, `${episodeName}.nfo`), contents: nfo("episodedetails", episodeFields) }] };
}
