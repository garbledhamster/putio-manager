import { promises as fs, constants } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isMediaLanguage } from "../media";
import type { MediaIdentity, SubtitleOutcome } from "../media";
import { publishMediaSidecar } from "./media-files";

const API = "https://api.opensubtitles.com/api/v1";
const MAX_JSON = 1024 * 1024, MAX_SUBTITLE = 2 * 1024 * 1024, TIMEOUT = 15000, MAX_CANDIDATES = 30;
type Input = { videoPath: string; root: string; originalName: string; identity: MediaIdentity; languages: string[]; apiKey: string; fetcher: typeof fetch; signal?: AbortSignal; beforePublish?: () => Promise<void> };
type Candidate = { id: number; hash: boolean; sdh: boolean };

// OpenSubtitles' 64-bit little-endian sum of file size and first/last 64 KiB.
async function movieHash(video: string): Promise<string | undefined> {
  const handle = await fs.open(video, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 131072 || !Number.isSafeInteger(stat.size)) return undefined;
    const buf = Buffer.alloc(131072);
    const first = await handle.read(buf, 0, 65536, 0);
    const last = await handle.read(buf, 65536, 65536, stat.size - 65536);
    if (first.bytesRead !== 65536 || last.bytesRead !== 65536) return undefined;
    let sum = BigInt(stat.size);
    for (let i = 0; i < buf.length; i += 8) sum = BigInt.asUintN(64, sum + buf.readBigUInt64LE(i));
    return sum.toString(16).padStart(16, "0");
  } finally { await handle.close(); }
}

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const onAbort = () => rejectAbort(signal.reason ?? new Error("Subtitle lookup interrupted."));
  signal.addEventListener("abort", onAbort, { once: true });
  try { return await Promise.race([work, aborted]); } finally { signal.removeEventListener("abort", onAbort); }
}
async function limited(input: Input, url: string, init: RequestInit, limit: number): Promise<Buffer> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  input.signal?.addEventListener("abort", abort, { once: true });
  if (input.signal?.aborted) controller.abort();
  const timer = setTimeout(abort, TIMEOUT);
  try {
    const response = await abortable(input.fetcher(url, { ...init, redirect: "error", signal: controller.signal }), controller.signal);
    if (response.status === 429 || response.status === 406) throw new Error("provider quota");
    if (!response.ok || !response.body) throw new Error("provider unavailable");
    const length = response.headers.get("content-length");
    if (length && (!/^\d+$/.test(length) || Number(length) > limit)) throw new Error("response too large");
    const reader = response.body.getReader(); const chunks: Buffer[] = []; let total = 0;
    try {
      while (true) {
        const part = await abortable(reader.read(), controller.signal); if (part.done) break;
        total += part.value.length; if (total > limit) { await reader.cancel(); throw new Error("response too large"); }
        chunks.push(Buffer.from(part.value));
      }
    } finally { if (controller.signal.aborted) void reader.cancel().catch(() => {}); else reader.releaseLock(); }
    return Buffer.concat(chunks);
  } finally { clearTimeout(timer); input.signal?.removeEventListener("abort", abort); }
}
async function json(input: Input, endpoint: string, init: RequestInit = {}): Promise<any> {
  const bytes = await limited(input, API + endpoint, { ...init, headers: { "Api-Key": input.apiKey, "User-Agent": "PutioManager v2.3.0", ...(init.headers || {}) } }, MAX_JSON);
  return JSON.parse(bytes.toString("utf8"));
}
function releaseName(name: string): string {
  return path.basename(name).replace(/\.(mkv|mp4|avi|mov|srt|webm)$/i, "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}
function matches(row: any, input: Input, language: string): Candidate[] {
  const a = row?.attributes, f = a?.feature_details;
  if (!a || !f || typeof a.language !== "string" || a.language.toLowerCase() !== language || a.foreign_parts_only !== false) return [];
  const identity = input.identity;
  const tmdb = identity.kind === "episode" ? (f.parent_tmdb_id ?? f.tmdb_id) : f.tmdb_id;
  const imdb = identity.kind === "episode" ? (f.parent_imdb_id ?? f.imdb_id) : f.imdb_id;
  const imdbNum = identity.imdbId?.replace(/^tt/, "").replace(/^0+/, "");
  if (tmdb != null && Number(tmdb) !== identity.tmdbId) return [];
  if (imdb != null && imdbNum && String(imdb).replace(/^tt/, "").replace(/^0+/, "") !== imdbNum) return [];
  if (tmdb == null && !(imdb != null && imdbNum)) return [];
  if (identity.kind === "movie" && identity.year && f.year != null && Number(f.year) !== identity.year) return [];
  if (identity.kind === "episode") {
    if (Number(f.season_number) !== identity.season || Number(f.episode_number) !== identity.episode) return [];
    const episodeId = Number(f.tmdb_id);
    if (identity.episodeTmdbId && f.parent_tmdb_id != null && Number.isSafeInteger(episodeId) && episodeId > 0 &&
        episodeId !== identity.episodeTmdbId) return [];
  }
  const cut = (name: string) => (name.toLowerCase().match(/(?:director[. _-]*s?[. _-]*cut|extended|theatrical|unrated|remastered)/g) || []).map(x => x.replace(/[^a-z]/g, "")).sort().join(",");
  if (typeof a.release === "string" && cut(a.release) && cut(a.release) !== cut(input.originalName)) return [];
  const hash = a.moviehash_match === true;
  if (!hash && (!a.release || releaseName(a.release) !== releaseName(input.originalName))) return [];
  if (!Array.isArray(a.files)) return [];
  return a.files.slice(0, 5).flatMap((file: any) => Number.isSafeInteger(file?.file_id) && file.file_id > 0 && (file.file_name === undefined || (typeof file.file_name === "string" && /\.srt$/i.test(file.file_name))) ? [{ id: file.file_id, hash, sdh: a.hearing_impaired === true }] : []);
}
function validSrt(data: Buffer): boolean {
  if (!data.length || data.includes(0)) return false;
  const text = data.toString("utf8");
  return !text.includes("\ufffd") && /(?:^|\n)\s*\d+\s*\r?\n\s*\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}/.test(text);
}
async function safeDirectory(input: Input): Promise<void> {
  const root = path.resolve(input.root), video = path.resolve(input.videoPath), dir = path.dirname(video);
  const rel = path.relative(root, dir);
  if (rel.startsWith(".." + path.sep) || rel === ".." || path.isAbsolute(rel)) throw new Error("unsafe location");
  const [rootStat, videoStat] = await Promise.all([fs.lstat(root), fs.lstat(video)]);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || videoStat.isSymbolicLink() || !videoStat.isFile()) throw new Error("unsafe location");
  const realRoot = await fs.realpath(root), realDir = await fs.realpath(dir), realVideo = await fs.realpath(video);
  if (path.resolve(realRoot) !== root || path.resolve(realDir) !== dir || path.resolve(realVideo) !== video) throw new Error("unsafe location");
}
function digest(data: Buffer): string { return createHash("sha256").update(data).digest("hex"); }
function escapeRegex(text: string): string { return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

export async function collectSubtitles(input: Input): Promise<Record<string, SubtitleOutcome>> {
  const caller = input.signal;
  const deadline = AbortSignal.timeout(30000);
  const results: Record<string, SubtitleOutcome> = {};
  const languages = [...new Set(input.languages)].filter(isMediaLanguage);
  let hash: string | undefined;
  try { await safeDirectory(input); hash = await movieHash(input.videoPath); }
  catch { for (const l of languages) results[l] = { status: "unavailable", saved: 0, message: "Subtitle location is unavailable or unsafe." }; return results; }
  const dir = path.dirname(input.videoPath), base = path.basename(input.videoPath, path.extname(input.videoPath));
  const budgetPerLanguage = Math.floor(30000 / Math.max(1, languages.length));
  for (const language of languages) {
    caller?.throwIfAborted();
    const signals = [deadline, AbortSignal.timeout(budgetPerLanguage)];
    if (caller) signals.push(caller);
    input = { ...input, signal: AbortSignal.any(signals) };
    let saved = 0;
    try {
      const pattern = new RegExp(`^${escapeRegex(base)}\\.${escapeRegex(language)}(?:\\.sdh)?(?:\\.Alternate [23])?\\.os-(\\d+)\\.srt$`, "i");
      const compatible = new RegExp(`^${escapeRegex(base)}\\.${escapeRegex(language)}(?:\\.(?:sdh|cc|forced|alternate [23]))*(?:\\.os-\\d+)?\\.srt$`, "i");
      const ids = new Set<number>(), hashes = new Set<string>(); let quota = false;
      for (const name of await fs.readdir(dir)) {
        const match = name.match(pattern);
        const recognized = compatible.test(name);
        const companion = name.toLowerCase().startsWith(`${base}.${language}.`.toLowerCase()) && name.toLowerCase().endsWith(".srt");
        if (!match && !companion && !recognized) continue;
        const target = path.join(dir, name), stat = await fs.lstat(target);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SUBTITLE) continue;
        const data = await fs.readFile(target); if (!validSrt(data)) continue;
        const hash = digest(data);
        if (recognized && !hashes.has(hash)) saved++;
        hashes.add(hash); if (match) ids.add(Number(match[1]));
      }
      if (saved >= 3) { results[language] = { status: "complete", saved }; continue; }
      const providerLanguage = language.replace(/-[a-z]{2}$/, region => region.toUpperCase());
      const params = new URLSearchParams({ languages: providerLanguage });
      if (input.identity.kind === "episode") {
        params.set("parent_tmdb_id", String(input.identity.tmdbId));
        params.set("season_number", String(input.identity.season));
        params.set("episode_number", String(input.identity.episode));
      } else params.set("tmdb_id", String(input.identity.tmdbId));
      // OpenSubtitles redirects unordered query parameters. Send its canonical order directly.
      params.sort();
      const searches: string[] = [];
      if (hash) { const q = new URLSearchParams(params); q.set("moviehash", hash); q.set("moviehash_match", "only"); q.sort(); searches.push(q.toString()); }
      searches.push(params.toString());
      const candidates: Candidate[] = []; let searchFailed = false;
      for (const query of searches) {
        input.signal?.throwIfAborted();
        try {
          const response = await json(input, `/subtitles?${query}`);
          if (!Array.isArray(response?.data)) throw new Error("invalid response");
          for (const row of response.data.slice(0, MAX_CANDIDATES)) candidates.push(...matches(row, input, language));
        } catch (error) { input.signal?.throwIfAborted(); searchFailed = true; if (error instanceof Error && error.message === "provider quota") quota = true; }
      }
      candidates.sort((a, b) => Number(b.hash) - Number(a.hash));
      const attempted = new Set<number>();
      for (const candidate of candidates.slice(0, MAX_CANDIDATES)) {
        if (saved >= 3 || input.signal?.aborted) break;
        if (attempted.has(candidate.id) || ids.has(candidate.id)) continue;
        attempted.add(candidate.id);
        try {
          const info = await json(input, "/download", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ file_id: candidate.id }) });
          const link = new URL(info?.link);
          if (link.protocol !== "https:" || link.hostname !== "dl.opensubtitles.com" || link.port || link.username || link.password) continue;
          const data = await limited(input, link.toString(), { headers: { "User-Agent": "PutioManager v2.3.0" } }, MAX_SUBTITLE);
          if (!validSrt(data) || hashes.has(digest(data))) continue;
          input.signal?.throwIfAborted();
          await safeDirectory(input);
          const label = `${base}.${language}${candidate.sdh ? ".sdh" : ""}${saved ? `.Alternate ${saved + 1}` : ""}.os-${candidate.id}.srt`;
          const target = path.join(dir, label);
          await publishMediaSidecar(input.root, target, data, async () => {
            try { await input.beforePublish?.(); } catch { throw new Error("Media publication verification failed."); }
            input.signal?.throwIfAborted();
          });
          hashes.add(digest(data)); ids.add(candidate.id); saved++;
        } catch (error) { input.signal?.throwIfAborted(); if (error instanceof Error && error.message === "Media publication verification failed.") throw error; if (error instanceof Error && error.message === "provider quota") quota = true; /* Try the next compatible result. */ }
      }
      results[language] = { status: saved >= 3 ? "complete" : saved ? "partial" : "unavailable", saved, ...(saved < 3 ? { message: quota ? "Subtitle provider rate or download limit reached; retry later." : searchFailed ? "Subtitle lookup was incomplete; retry is available." : "Fewer than three compatible subtitles were available; retry is available." } : {}) };
    } catch (error) {
      caller?.throwIfAborted();
      if (error instanceof Error && error.message === "Media publication verification failed.") throw error;
      results[language] = { status: saved ? "partial" : "unavailable", saved, message: input.signal?.aborted
        ? "Subtitle lookup reached its time limit; retry is available." : "Subtitle lookup was unavailable; retry is available." };
    }
  }
  return results;
}
