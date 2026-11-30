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
}
export type LibraryCopyResult = { copy: LibraryCopy; exact: boolean } | { review: true } | undefined;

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

export async function findLibraryCopy(input: FindLibraryCopyInput): Promise<LibraryCopyResult> {
  const { incoming, mediaIdentity, signal } = input;
  aborted(signal);
  if (incoming.isFolder || !isMediaVideo(incoming.name)) return undefined;
  const root = path.resolve(input.root);
  let review = false;
  const matches: { copy: LibraryCopy; exact: boolean }[] = [];
  const seen = new Set<string>();
  const consider = async (candidate: TrustedLibraryCandidate, legacy: boolean) => {
    if (!samePath(root, candidate.root)) return;
    const key = process.platform === "win32" ? path.resolve(candidate.path).toLowerCase() : path.resolve(candidate.path);
    if (seen.has(key)) return;
    seen.add(key);
    if (mediaIdentity && candidate.identity && !sameIdentity(mediaIdentity, candidate.identity)) { review = true; return; }
    if (ambiguous.test(incoming.name) || ambiguous.test(path.basename(candidate.path))) { review = true; return; }
    try {
      const proof = await captureLibraryFile(root, candidate.path, signal);
      if (candidate.managedJobId && !finalized(candidate, proof)) { review = true; return; }
      const copy: LibraryCopy = { path: path.resolve(candidate.path), root, proof, ...(candidate.managedJobId ? { managedJobId: candidate.managedJobId } : {}), ...(candidate.identity ? { identity: candidate.identity } : {}) };
      const exact = byteMatch(incoming, proof) || (!legacy && deliveredMatch(incoming, candidate, proof));
      matches.push({ copy, exact });
    } catch (error) { if (signal?.aborted) throw error; if ((error as NodeJS.ErrnoException).code !== "ENOENT") review = true; }
  };
  for (const candidate of input.candidates ?? []) await consider(candidate, false);
  if (input.canonicalPath && mediaIdentity) {
    try {
      const expected = planMedia(root, incoming.name, mediaIdentity).destination;
      if (!samePath(expected, input.canonicalPath)) { review = true; }
      else {
        const dir = path.dirname(expected);
        await ensureSafeDirectory(root, dir, false);
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (!isMediaVideo(entry.name)) continue;
          // The canonical folder identifies the provider, but arbitrary videos in it
          // can be trailers or entirely unrelated files. Require the canonical stem
          // or Jellyfin's canonical-stem + " - version" naming convention.
          const expectedStem = path.basename(expected, path.extname(expected));
          const stem = path.basename(entry.name, path.extname(entry.name));
          const lowerStem = stem.toLocaleLowerCase("en-US");
          const lowerExpected = expectedStem.toLocaleLowerCase("en-US");
          if (lowerStem !== lowerExpected && !lowerStem.startsWith(`${lowerExpected} - `)) continue;
          const suffix = lowerStem.slice(lowerExpected.length);
          if (/\b(?:trailer|sample|featurette|behind[ ._-]*the[ ._-]*scenes|extras?)\b/i.test(suffix)) continue;
          await consider({ root, path: path.join(dir, entry.name), identity: mediaIdentity, accountMatches: false }, true);
        }
      }
    } catch (error) { if (signal?.aborted) throw error; if ((error as NodeJS.ErrnoException).code !== "ENOENT") review = true; }
  }
  if (review || matches.length > 1) return { review: true };
  return matches[0];
}
