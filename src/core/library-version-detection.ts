import { constants, promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { RemoteFile } from "../shared";
import type { MediaIdentity } from "../media";
import { ensureSafeDirectory, samePath } from "./downloads";
import type { DownloadRecovery } from "./downloads";
import { isMediaVideo, planMedia } from "./media-metadata";

export interface LibraryFileProof { dev: string; ino: string; length: number; sha256: string; sha1: string }
export interface LibraryCopy { path: string; root: string; proof: LibraryFileProof; managedJobId?: string; identity?: MediaIdentity }
export interface TrustedLibraryCandidate {
  path: string; root: string; managedJobId?: string; identity?: MediaIdentity;
  source?: DownloadRecovery["source"]; finalization?: DownloadRecovery["finalization"];
  accountMatches: boolean;
}
export interface FindLibraryCopyInput {
  root: string; incoming: RemoteFile; mediaIdentity?: MediaIdentity; canonicalPath?: string;
  candidates?: TrustedLibraryCandidate[]; signal?: AbortSignal;
  onProgress?: (event: { phase: "scanning" | "comparing"; directories: number; files: number; candidates: number }) => void;
}
export type LibraryCopyResult = { copy: LibraryCopy; exact: boolean } | { review: true; unavailable?: true } | undefined;

function aborted(signal?: AbortSignal): void { signal?.throwIfAborted(); }
function sameStat(a: Awaited<ReturnType<import("node:fs/promises").FileHandle["stat"]>>, b: typeof a): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}
/** Hash an open regular file and check its path, inode and metadata before and after the read. */
export async function captureLibraryFile(root: string, file: string, signal?: AbortSignal): Promise<LibraryFileProof> {
  aborted(signal);
  root = path.resolve(root); file = path.resolve(file);
  await ensureSafeDirectory(root, path.dirname(file), false);
  const beforePath = await fs.lstat(file, { bigint: true });
  if (!beforePath.isFile() || beforePath.isSymbolicLink()) throw new Error("Unsafe library file.");
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || !sameStat(before, beforePath)) throw new Error("Library file changed.");
    const sha256 = createHash("sha256"), sha1 = createHash("sha1"); let length = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
      aborted(signal); sha256.update(chunk); sha1.update(chunk); length += chunk.length;
    }
    const after = await handle.stat({ bigint: true });
    const current = await fs.lstat(file, { bigint: true });
    await ensureSafeDirectory(root, path.dirname(file), false);
    if (!current.isFile() || current.isSymbolicLink() || !sameStat(before, after) || !sameStat(before, current) || BigInt(length) !== before.size)
      throw new Error("Library file changed.");
    return { dev: String(before.dev), ino: String(before.ino), length, sha256: sha256.digest("hex"), sha1: sha1.digest("hex") };
  } finally { await handle.close(); }
}
/** False means the saved proof no longer identifies the file, or it is inaccessible. */
export async function verifyLibraryFile(copy: LibraryCopy, signal?: AbortSignal): Promise<boolean> {
  try {
    const proof = await captureLibraryFile(copy.root, copy.path, signal);
    return proof.dev === copy.proof.dev && proof.ino === copy.proof.ino && proof.length === copy.proof.length && proof.sha256 === copy.proof.sha256 && proof.sha1 === copy.proof.sha1;
  } catch (error) { if (signal?.aborted) throw error; return false; }
}
const ambiguous = /\b(?:extended|unrated|remastered|remaster|director(?:s|'s)?[ ._-]*cut|theatrical|uncut|special[ ._-]*edition|collection|complete|pack|proper|repack)\b|\bS\d{1,2}E\d{1,3}(?:[ ._-]*E\d{1,3}|[ ._-]*-[ ._-]*(?:S\d{1,2})?E?\d{1,3})/i;
function sameIdentity(a: MediaIdentity, b: MediaIdentity): boolean {
  return a.kind === b.kind && a.tmdbId === b.tmdbId && (a.kind === "movie" || (a.season === b.season && a.episode === b.episode && a.season !== undefined && a.episode !== undefined));
}
function hashValid(value?: string): value is string { return !!value && /^[a-f\d]{40}$/i.test(value); }
function byteMatch(incoming: RemoteFile, proof: LibraryFileProof): boolean {
  return incoming.sizeKnown !== false && Number.isSafeInteger(incoming.size) && incoming.size >= 0 && incoming.size === proof.length && hashValid(incoming.sha1) && incoming.sha1.toLowerCase() === proof.sha1;
}
function finalized(candidate: TrustedLibraryCandidate, proof: LibraryFileProof): boolean {
  const f = candidate.finalization;
  return !!candidate.managedJobId && !!f && f.phase === "published" && f.verification === "verified" &&
    f.dev === proof.dev && f.ino === proof.ino && f.length === proof.length && f.sha256 === proof.sha256;
}
function deliveredMatch(incoming: RemoteFile, candidate: TrustedLibraryCandidate, proof: LibraryFileProof): boolean {
  const s = candidate.source, f = candidate.finalization;
  if (!candidate.accountMatches || !s || !f || !finalized(candidate, proof) || s.kind !== "file" || s.id !== incoming.id ||
      incoming.sizeKnown === false || s.expectedBytes !== incoming.size || incoming.size !== proof.length) return false;
  // The same authenticated ID, timestamp, length and original verification checksum
  // together corroborate the previously verified source; CRC alone never proves a match.
  return !!s.updatedAt && Number.isFinite(Date.parse(s.updatedAt)) && s.updatedAt === incoming.updatedAt && !!s.crc32 && !!incoming.crc32 &&
    /^[a-f\d]{8}$/i.test(s.crc32) && s.crc32.toLowerCase() === incoming.crc32.toLowerCase();
}

// Filename parsing is candidate discovery, never proof of a nonidentical work.
function filenameIdentity(name: string): { title: string; year?: number; season?: number; episode?: number } | undefined {
  const stem = path.basename(name, path.extname(name)).normalize("NFKC");
  const episode = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]*e(\d{1,3})(?=$|[^a-z0-9])/i.exec(stem);
  const year = /(?:^|[^\d])((?:19|20)\d{2})(?=$|[^\d])/.exec(stem);
  const release = /(?:^|[ ._\-\[(])(?:2160p|1080p|720p|480p|4k|uhd|web[ ._-]?(?:dl|rip)|blu[ ._-]?ray|bdrip|hdtv|x26[45]|h[ ._-]?26[45]|hevc|av1|aac|dts)(?=$|[ ._\-\])])/i.exec(stem);
  const stop = Math.min(...[episode?.index, year?.index, release?.index].filter((n): n is number => n !== undefined), stem.length);
  const title = stem.slice(0, stop).toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
  if (!title) return undefined;
  return { title, ...(year ? { year: Number(year[1]) } : {}), ...(episode ? { season: Number(episode[1]), episode: Number(episode[2]) } : {}) };
}
function plausibleFilename(a: string, b: string): boolean {
  const x = filenameIdentity(a), y = filenameIdentity(b);
  if (!x || !y || x.title !== y.title || (x.year && y.year && x.year !== y.year)) return false;
  return x.season === y.season && x.episode === y.episode;
}

export async function findLibraryCopy(input: FindLibraryCopyInput): Promise<LibraryCopyResult> {
  const { incoming, mediaIdentity, signal } = input;
  aborted(signal);
  if (incoming.isFolder || !isMediaVideo(incoming.name)) return undefined;
  const root = path.resolve(input.root);
  let review = false;
  let unavailable = false;
  let directories = 0, files = 0, candidates = 0, visitedEntries = 0;
  const deadline = Date.now() + 10000;
  const timeout = AbortSignal.timeout(60000);
  const boundedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const progress = (phase: "scanning" | "comparing") => input.onProgress?.({ phase, directories, files, candidates });
  const matches: { copy: LibraryCopy; exact: boolean }[] = [];
  const seen = new Set<string>();
  const queued = new Set<string>();
  const pendingCopies: { candidate: TrustedLibraryCandidate; legacy: boolean; untrusted?: boolean }[] = [];
  const enqueue = (candidate: TrustedLibraryCandidate, legacy: boolean, untrusted = false) => {
    if (!samePath(root, candidate.root)) return;
    const key = process.platform === "win32" ? path.resolve(candidate.path).toLowerCase() : path.resolve(candidate.path);
    if (queued.has(key)) return;
    queued.add(key);
    if (pendingCopies.length >= 24) { unavailable = true; return; }
    pendingCopies.push({ candidate, legacy, untrusted });
  };
  const consider = async (candidate: TrustedLibraryCandidate, legacy: boolean) => {
    if (!samePath(root, candidate.root)) return;
    const key = process.platform === "win32" ? path.resolve(candidate.path).toLowerCase() : path.resolve(candidate.path);
    if (seen.has(key)) return;
    seen.add(key);
    if (mediaIdentity && candidate.identity && !sameIdentity(mediaIdentity, candidate.identity)) { review = true; return; }
    if (ambiguous.test(incoming.name) || ambiguous.test(path.basename(candidate.path))) { review = true; return; }
    try {
      const proof = await captureLibraryFile(root, candidate.path, boundedSignal);
      if (candidate.managedJobId && !finalized(candidate, proof)) { review = true; return; }
      const copy: LibraryCopy = { path: path.resolve(candidate.path), root, proof, ...(candidate.managedJobId ? { managedJobId: candidate.managedJobId } : {}), ...(candidate.identity ? { identity: candidate.identity } : {}) };
      const exact = byteMatch(incoming, proof) || (!legacy && deliveredMatch(incoming, candidate, proof));
      matches.push({ copy, exact });
    } catch (error) { if (signal?.aborted) throw error; if (timeout.aborted) unavailable = true; else if ((error as NodeJS.ErrnoException).code !== "ENOENT") review = true; }
  };
  for (const candidate of input.candidates ?? []) enqueue(candidate, false);
  let canonicalDir: string | undefined, canonicalStem: string | undefined;
  if (input.canonicalPath && mediaIdentity) {
    const expected = planMedia(root, incoming.name, mediaIdentity).destination;
    if (!samePath(expected, input.canonicalPath)) review = true;
    else { canonicalDir = path.dirname(expected); canonicalStem = path.basename(expected, path.extname(expected)).toLocaleLowerCase("en-US"); }
  }
  // Scan only the engine's authorized root. Never follow directory links, and
  // stop conservatively if a large, slow, or inaccessible tree is incomplete.
  const pending = [root];
  while (pending.length) {
    aborted(signal);
    if (directories >= 500 || visitedEntries >= 10000 || Date.now() >= deadline) { unavailable = true; break; }
    const dir = pending.shift()!;
    try {
      await ensureSafeDirectory(root, dir, false);
      progress("scanning");
      const entries = await fs.opendir(dir);
      directories++;
      for await (const entry of entries) {
        if (visitedEntries >= 10000 || Date.now() >= deadline) { unavailable = true; break; }
        const full = path.join(dir, entry.name);
        visitedEntries++;
        if (entry.isDirectory()) { if (/^\.putio-/i.test(entry.name)) continue; if (pending.length + directories >= 500) unavailable = true; else pending.push(full); continue; }
        if (!isMediaVideo(entry.name) || /\b(?:trailer|sample|featurette|behind[ ._-]*the[ ._-]*scenes|extras?)\b/i.test(entry.name)) continue;
        if (entry.isFile()) files++;
        const stem = path.basename(entry.name, path.extname(entry.name)).toLocaleLowerCase("en-US");
        if (canonicalDir && canonicalStem && samePath(dir, canonicalDir) && (stem === canonicalStem || stem.startsWith(`${canonicalStem} - `))) {
          enqueue({ root, path: full, identity: mediaIdentity, accountMatches: false }, true);
          continue;
        }
        if (!entry.isFile()) continue;
        if (!plausibleFilename(incoming.name, entry.name)) continue;
        const key = process.platform === "win32" ? path.resolve(full).toLowerCase() : path.resolve(full);
        if (seen.has(key)) continue;
        if (ambiguous.test(incoming.name) || ambiguous.test(entry.name)) { review = true; continue; }
        const tags = [...entry.name.matchAll(/\[tmdbid-(\d+)\]/gi)];
        const parsed = filenameIdentity(entry.name);
        const title = mediaIdentity && filenameIdentity(mediaIdentity.title)?.title;
        if (tags.length > 1 || (tags.length && mediaIdentity && Number(tags[0][1]) !== mediaIdentity.tmdbId)) { review = true; continue; }
        if (mediaIdentity && parsed && (parsed.title !== title || (parsed.year && mediaIdentity.year && parsed.year !== mediaIdentity.year) ||
            (mediaIdentity.kind === "movie" ? parsed.season !== undefined : parsed.season !== mediaIdentity.season || parsed.episode !== mediaIdentity.episode))) { review = true; continue; }
        if (mediaIdentity && parsed && tags.length === 1 && parsed.title === title &&
            (!parsed.year || !mediaIdentity.year || parsed.year === mediaIdentity.year) &&
            (mediaIdentity.kind === "movie" ? parsed.season === undefined : parsed.season === mediaIdentity.season && parsed.episode === mediaIdentity.episode)) {
          enqueue({ root, path: full, identity: mediaIdentity, accountMatches: false }, true);
          continue;
        }
        const seasonFolder = /^season[ ._-]+(\d{1,2})$/i.exec(path.basename(dir));
        const showFolder = path.basename(path.dirname(dir));
        const folderTags = [...showFolder.matchAll(/\[tmdbid-(\d+)\]/gi)];
        const show = filenameIdentity(showFolder);
        if (mediaIdentity?.kind === "episode" && seasonFolder && folderTags.length &&
            (folderTags.length !== 1 || Number(folderTags[0][1]) !== mediaIdentity.tmdbId || Number(seasonFolder[1]) !== mediaIdentity.season ||
             show?.title !== title || (!!mediaIdentity.year && show?.year !== mediaIdentity.year))) { review = true; continue; }
        if (mediaIdentity?.kind === "episode" && parsed && parsed.title === title && parsed.season === mediaIdentity.season &&
            parsed.episode === mediaIdentity.episode && seasonFolder && Number(seasonFolder[1]) === mediaIdentity.season &&
            show?.title === title && (!mediaIdentity.year || show.year === mediaIdentity.year) &&
            folderTags.length === 1 && Number(folderTags[0][1]) === mediaIdentity.tmdbId) {
          enqueue({ root, path: full, identity: mediaIdentity, accountMatches: false }, true);
        } else enqueue({ root, path: full, accountMatches: false }, true, true);
      }
    } catch (error) { if (signal?.aborted) throw error; unavailable = true; }
  }
  progress("scanning");
  if (unavailable) return { review: true, unavailable: true };
  for (const { candidate, legacy, untrusted } of pendingCopies) {
    aborted(signal);
    candidates++; progress("comparing");
    if (!untrusted) { await consider(candidate, legacy); continue; }
    try {
      const stat = await fs.lstat(candidate.path);
      if (!hashValid(incoming.sha1) || incoming.sizeKnown === false || stat.size !== incoming.size) { review = true; continue; }
      const proof = await captureLibraryFile(root, candidate.path, boundedSignal);
      if (byteMatch(incoming, proof)) matches.push({ copy: { root, path: candidate.path, proof }, exact: true });
      else review = true;
    } catch (error) { if (signal?.aborted) throw error; unavailable = true; }
  }
  if (unavailable) return { review: true, unavailable: true };
  if (review || matches.length > 1) return { review: true };
  return matches[0];
}
