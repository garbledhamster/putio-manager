import { constants, promises as fs } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { ensureSafeDirectory } from "./downloads";
import { captureLibraryFile, verifyLibraryFile } from "./library-version-detection";
import { syncAnchorDirectory } from "./staged-delivery";
import type { LibraryCopy } from "./library-version-detection";

/** The caller must durably store each intent before resolving persist. */
export interface LibraryMoveIntent {
  version: 1;
  original: LibraryCopy;
  directory: string;
  held: string;
  phase: "planned" | "move-pending" | "held" | "restore-pending" | "restored";
}
export type PersistLibraryMove = (intent: LibraryMoveIntent) => Promise<void>;

async function privateDirectory(intent: LibraryMoveIntent): Promise<void> {
  const parent = path.dirname(intent.original.path);
  if (path.dirname(intent.directory) !== parent || path.dirname(intent.held) !== intent.directory || path.basename(intent.held) !== "original" || !/^\.putio-replacement-[0-9a-f-]{36}$/i.test(path.basename(intent.directory))) throw new Error("Invalid replacement intent.");
  await ensureSafeDirectory(intent.original.root, intent.directory, false);
  const stat = await fs.lstat(intent.directory);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid())))) throw new Error("Replacement holding directory is not private.");
}

/** Create a fresh plan. The caller reserves the item and persists this plan before starting. */
export function planLibraryMove(original: LibraryCopy): LibraryMoveIntent {
  const directory = path.join(path.dirname(original.path), `.putio-replacement-${randomUUID()}`);
  return { version: 1, original, directory, held: path.join(directory, "original"), phase: "planned" };
}

/** Move without destroying the source; never overwrite a pre-existing holding directory. */
export async function holdLibraryOriginal(intent: LibraryMoveIntent, persist: PersistLibraryMove, signal?: AbortSignal): Promise<void> {
  if (intent.phase !== "planned") throw new Error("Replacement move needs recovery.");
  signal?.throwIfAborted();
  await ensureSafeDirectory(intent.original.root, path.dirname(intent.original.path), false);
  if (!await verifyLibraryFile(intent.original, signal)) throw new Error("Library original changed.");
  await persist({ ...intent });
  await fs.mkdir(intent.directory, { mode: 0o700 });
  await privateDirectory(intent);
  await syncAnchorDirectory(path.dirname(intent.directory));
  intent.phase = "move-pending"; await persist({ ...intent });
  signal?.throwIfAborted();
  if (!await verifyLibraryFile(intent.original, signal)) throw new Error("Library original changed.");
  await privateDirectory(intent);
  await fs.rename(intent.original.path, intent.held);
  await syncAnchorDirectory(intent.directory);
  await syncAnchorDirectory(path.dirname(intent.directory));
  const held = { ...intent.original, path: intent.held };
  if (!await verifyLibraryFile(held, signal)) throw new Error("Moved file differs from original; preserve it for review.");
  intent.phase = "held"; await persist({ ...intent });
}

/** Reconcile a move after interruption. A foreign entry is preserved and blocks recovery. */
export async function restoreHeldLibraryOriginal(intent: LibraryMoveIntent, persist: PersistLibraryMove, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await privateDirectory(intent);
  const held = { ...intent.original, path: intent.held };
  if (!await verifyLibraryFile(held, signal)) throw new Error("Held file is missing or changed; preserve it for review.");
  intent.phase = "restore-pending"; await persist({ ...intent });
  signal?.throwIfAborted();
  await privateDirectory(intent);
  await ensureSafeDirectory(intent.original.root, path.dirname(intent.original.path), false);
  try { await fs.link(intent.held, intent.original.path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !await verifyLibraryFile(intent.original, signal)) throw error;
  }
  await syncAnchorDirectory(path.dirname(intent.original.path));
  if (!await verifyLibraryFile(intent.original, signal)) throw new Error("Restored file did not verify.");
  intent.phase = "restored"; await persist({ ...intent });
}

export { captureLibraryFile, verifyLibraryFile };
export type { LibraryCopy, LibraryFileProof } from "./library-version-detection";

export type LibraryReplacementPhase = "planned" | "backup-directory-ready" | "holding-directory-ready" | "backup-ready" | "candidate-ready" | "move-pending" | "held" | "publish-pending" | "installed" | "restore-pending" | "installed-held" | "restore-publish-pending" | "restored";
export interface LibrarySidecar {
  source: LibraryCopy;
  held: string;
  backupPath?: string;
  backup?: LibraryCopy;
  phase: "planned" | "backed-up" | "move-pending" | "held" | "restore-pending" | "restored";
}
export interface LibraryReplacementIntent {
  version: 1;
  original: LibraryCopy;
  candidate: LibraryCopy;
  backupRoot: string;
  backupDirectory: string;
  backupPath: string;
  candidatePath: string;
  installedHoldPath: string;
  move: LibraryMoveIntent;
  backup?: LibraryCopy;
  preparedCandidate?: LibraryCopy;
  installed?: LibraryCopy;
  sidecars?: LibrarySidecar[];
  newSidecars?: LibrarySidecar[];
  phase: LibraryReplacementPhase;
}
export type PersistLibraryReplacement = (intent: LibraryReplacementIntent) => Promise<void>;

function within(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
function sameContent(a: LibraryCopy, b: LibraryCopy): boolean {
  return a.proof.length === b.proof.length && a.proof.sha256 === b.proof.sha256 && a.proof.sha1 === b.proof.sha1;
}
async function exists(file: string): Promise<boolean> {
  try { await fs.lstat(file); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
async function checkpoint(intent: LibraryReplacementIntent, persist: PersistLibraryReplacement, phase: LibraryReplacementPhase): Promise<void> {
  intent.phase = phase; await persist(structuredClone(intent));
}
function validateReplacement(intent: LibraryReplacementIntent): void {
  const { original, candidate, backupRoot, backupDirectory, backupPath, move, candidatePath, installedHoldPath } = intent;
  if (intent.version !== 1 || ![original.root, original.path, candidate.root, candidate.path, backupRoot].every(path.isAbsolute) ||
      within(original.root, backupRoot) || within(backupRoot, original.root) ||
      path.extname(original.path).toLowerCase() !== path.extname(candidate.path).toLowerCase() || !path.extname(original.path) ||
      original.path === candidate.path || path.dirname(backupDirectory) !== backupRoot ||
      !/^\.putio-backup-[0-9a-f]{64}$/i.test(path.basename(backupDirectory)) || backupPath !== path.join(backupDirectory, "original") ||
      move.original.path !== original.path || move.original.root !== original.root ||
      candidatePath !== path.join(move.directory, "candidate.tmp") || installedHoldPath !== path.join(move.directory, "installed")) throw new Error("Invalid replacement intent.");
}
async function checkPrivateBackup(intent: LibraryReplacementIntent): Promise<void> {
  await ensureSafeDirectory(intent.backupRoot, intent.backupDirectory, false);
  const s = await fs.lstat(intent.backupDirectory);
  if (!s.isDirectory() || s.isSymbolicLink() || (process.platform !== "win32" && ((s.mode & 0o077) !== 0 || (typeof process.getuid === "function" && s.uid !== process.getuid())))) throw new Error("Replacement backup directory is not private.");
}
async function capacity(root: string, bytes: number): Promise<void> {
  const stats = await fs.statfs(root, { bigint: true });
  if (!Number.isSafeInteger(bytes) || bytes < 0 || stats.bsize <= 0n || stats.bavail * stats.bsize < BigInt(bytes)) throw new Error("Insufficient replacement storage.");
}
/** Capture only unambiguous matching subtitles; shared NFO and artwork are untouched. */
async function discoverSidecars(copy: LibraryCopy, signal?: AbortSignal): Promise<LibraryCopy[]> {
  await ensureSafeDirectory(copy.root, path.dirname(copy.path), false);
  const base = path.basename(copy.path, path.extname(copy.path)).toLowerCase();
  const supported = new Set([".srt", ".ass", ".ssa", ".sub", ".idx", ".vtt"]);
  const ambiguous = new Set([".smi", ".sup", ".ttml", ".dfxp", ".mka", ".m4a", ".aac", ".ac3", ".eac3", ".dts", ".dtshd", ".truehd", ".thd", ".flac", ".wav", ".aiff", ".mp3", ".ogg", ".opus"]);
  const found: string[] = [];
  for (const name of (await fs.readdir(path.dirname(copy.path))).sort()) {
    const lower = name.toLowerCase(), ext = path.extname(lower), stem = lower.slice(0, -ext.length);
    if (stem !== base && !stem.startsWith(`${base}.`)) continue;
    if (ambiguous.has(ext)) throw new Error("Ambiguous media companion requires review.");
    if (!supported.has(ext)) continue;
    const suffix = stem.slice(base.length);
    if (suffix && !/^\.(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})*|[0-9]+|forced|sdh|cc|default|alternate|alt)(?:\.(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})*|[0-9]+|forced|sdh|cc|default|alternate|alt))*$/i.test(suffix)) throw new Error("Ambiguous subtitle name requires review.");
    found.push(name);
  }
  const lowerNames = new Set(found.map(name => name.toLowerCase()));
  if (lowerNames.size !== found.length) throw new Error("Ambiguous subtitle names require review.");
  for (const name of found) {
    const lower = name.toLowerCase(), ext = path.extname(lower);
    if ((ext === ".sub" || ext === ".idx") && !lowerNames.has(`${lower.slice(0, -ext.length)}${ext === ".sub" ? ".idx" : ".sub"}`)) throw new Error("Unpaired subtitle requires review.");
  }
  const result: LibraryCopy[] = [];
  for (const name of found) {
    const file = path.join(path.dirname(copy.path), name);
    const proof = await captureLibraryFile(copy.root, file, signal);
    if (proof.length > 64 * 1024 * 1024) throw new Error("Subtitle is too large to verify.");
    result.push({ root: copy.root, path: file, proof });
  }
  return result;
}
/** Copy into an exclusive new file; failures leave an unclaimed artifact for review. */
async function copyProved(source: LibraryCopy, root: string, target: string, signal?: AbortSignal): Promise<LibraryCopy> {
  signal?.throwIfAborted();
  if (!await verifyLibraryFile(source, signal)) throw new Error("Replacement source changed.");
  await ensureSafeDirectory(root, path.dirname(target), false);
  await capacity(root, source.proof.length);
  const input = await fs.open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let output: fs.FileHandle | undefined;
  try {
    const opened = await input.stat({ bigint: true });
    if (!opened.isFile() || String(opened.dev) !== source.proof.dev || String(opened.ino) !== source.proof.ino || Number(opened.size) !== source.proof.length) throw new Error("Replacement source changed.");
    output = await fs.open(target, "wx", 0o600);
    const buffer = Buffer.alloc(128 * 1024); let offset = 0;
    while (offset < source.proof.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, source.proof.length - offset), offset);
      if (!bytesRead) throw new Error("Replacement source changed.");
      for (let written = 0; written < bytesRead;) {
        const result = await output.write(buffer, written, bytesRead - written, offset + written);
        if (!result.bytesWritten) throw new Error("Replacement copy failed.");
        written += result.bytesWritten;
      }
      offset += bytesRead;
    }
    await output.sync();
  } finally { try { if (output) await output.close(); } finally { await input.close(); } }
  await syncAnchorDirectory(path.dirname(target));
  if (!await verifyLibraryFile(source, signal)) throw new Error("Replacement source changed.");
  const copied: LibraryCopy = { root, path: target, proof: await captureLibraryFile(root, target, signal) };
  if (!sameContent(source, copied)) throw new Error("Replacement copy failed verification.");
  return copied;
}

function sidecarPlans(intent: LibraryReplacementIntent, copies: LibraryCopy[], newer: boolean): LibrarySidecar[] {
  return copies.map((source, i) => ({ source, held: path.join(intent.move.directory, `${newer ? "new" : "old"}-subtitle-${i}`), ...(newer ? {} : { backupPath: path.join(intent.backupDirectory, `subtitle-${i}`) }), phase: "planned" }));
}
function validateSidecars(intent: LibraryReplacementIntent, sides: LibrarySidecar[], newer: boolean): void {
  sides.forEach((side, i) => {
    if (side.source.root !== intent.original.root || path.dirname(side.source.path) !== path.dirname(intent.original.path) ||
        side.held !== path.join(intent.move.directory, `${newer ? "new" : "old"}-subtitle-${i}`) ||
        (newer ? side.backupPath !== undefined : side.backupPath !== path.join(intent.backupDirectory, `subtitle-${i}`))) throw new Error("Invalid subtitle intent.");
  });
}
async function saveSides(intent: LibraryReplacementIntent, persist: PersistLibraryReplacement): Promise<void> { await persist(structuredClone(intent)); }
async function holdSidecars(intent: LibraryReplacementIntent, sides: LibrarySidecar[], newer: boolean, persist: PersistLibraryReplacement, signal?: AbortSignal): Promise<void> {
  validateSidecars(intent, sides, newer);
  for (const side of sides) {
    signal?.throwIfAborted(); await privateDirectory(intent.move);
    if (!newer && side.phase === "planned") {
      await checkPrivateBackup(intent);
      side.backup = await copyProved(side.source, intent.backupRoot, side.backupPath!, signal);
      side.phase = "backed-up"; await saveSides(intent, persist);
    }
    if (side.phase === "planned" || side.phase === "backed-up") {
      if (!newer && (!side.backup || !await verifyLibraryFile(side.backup, signal))) throw new Error("Subtitle backup changed.");
      if (!await verifyLibraryFile(side.source, signal)) throw new Error("Subtitle changed.");
      side.phase = "move-pending"; await saveSides(intent, persist);
    }
    if (side.phase === "move-pending") {
      if (!await exists(side.held)) {
        if (!await verifyLibraryFile(side.source, signal)) throw new Error("Subtitle changed.");
        await fs.rename(side.source.path, side.held);
        await syncAnchorDirectory(intent.move.directory); await syncAnchorDirectory(path.dirname(side.source.path));
      }
      if (!await verifyLibraryFile({ ...side.source, path: side.held }, signal)) throw new Error("Moved subtitle changed; preserve it for review.");
      side.phase = "held"; await saveSides(intent, persist);
    }
    if (side.phase !== "held" || await exists(side.source.path) || !await verifyLibraryFile({ ...side.source, path: side.held }, signal) ||
        (!newer && (!side.backup || !await verifyLibraryFile(side.backup, signal)))) throw new Error("Subtitle move needs review.");
  }
}
async function requireOnlyRestoredSidecars(intent: LibraryReplacementIntent, allowed: LibrarySidecar[], signal?: AbortSignal): Promise<void> {
  const present = await discoverSidecars(intent.original, signal);
  for (const item of present) {
    const side = allowed.find(x => x.source.path === item.path);
    if (!side || !await verifyLibraryFile(side.source, signal)) throw new Error("Unexpected subtitle requires review.");
  }
}
async function restoreSidecars(intent: LibraryReplacementIntent, sides: LibrarySidecar[], persist: PersistLibraryReplacement, signal?: AbortSignal): Promise<void> {
  validateSidecars(intent, sides, false);
  for (const side of sides) {
    if (!side.backup || !await verifyLibraryFile(side.backup, signal) || !await verifyLibraryFile({ ...side.source, path: side.held }, signal)) throw new Error("Subtitle backup changed.");
    if (side.phase !== "restored") { side.phase = "restore-pending"; await saveSides(intent, persist); }
    signal?.throwIfAborted();
    try { await fs.link(side.held, side.source.path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !await verifyLibraryFile(side.source, signal)) throw error; }
    await syncAnchorDirectory(path.dirname(side.source.path));
    if (!await verifyLibraryFile(side.source, signal)) throw new Error("Restored subtitle changed.");
    side.phase = "restored"; await saveSides(intent, persist);
  }
}

/** Caller reserves the item and durably persists the returned intent before execution. */
export function planLibraryReplacement(input: { original: LibraryCopy; candidate: LibraryCopy; backupRoot: string; backupKey: string }): LibraryReplacementIntent {
  if (!input.backupKey || input.backupKey.length > 4096) throw new Error("Invalid replacement backup key.");
  const move = planLibraryMove(input.original);
  const backupDirectory = path.join(input.backupRoot, `.putio-backup-${createHash("sha256").update(input.backupKey).digest("hex")}`);
  const result: LibraryReplacementIntent = { version: 1, original: input.original, candidate: input.candidate, backupRoot: input.backupRoot, backupDirectory, backupPath: path.join(backupDirectory, "original"), candidatePath: path.join(move.directory, "candidate.tmp"), installedHoldPath: path.join(move.directory, "installed"), move, phase: "planned" };
  validateReplacement(result); return result;
}

/** Resume a replacement. Unknown artifacts are never adopted or removed. */
async function runReplacement(intent: LibraryReplacementIntent, persist: PersistLibraryReplacement, signal?: AbortSignal): Promise<void> {
  validateReplacement(intent); signal?.throwIfAborted();
  if (["restore-pending", "installed-held", "restore-publish-pending", "restored"].includes(intent.phase)) throw new Error("Replacement is being restored.");
  if (intent.phase === "installed") {
    if (!intent.installed || !intent.backup || !await verifyLibraryFile(intent.installed, signal) || !await verifyLibraryFile(intent.backup, signal)) throw new Error("Replacement needs review.");
    if (!intent.sidecars) throw new Error("Subtitle intent missing.");
    validateSidecars(intent, intent.sidecars, false);
    for (const side of intent.sidecars) if (!side.backup || !await verifyLibraryFile(side.backup, signal) || !await verifyLibraryFile({ ...side.source, path: side.held }, signal)) throw new Error("Subtitle backup changed.");
    return;
  }
  if (intent.phase === "planned") {
    const current = await discoverSidecars(intent.original, signal);
    if (!intent.sidecars) { intent.sidecars = sidecarPlans(intent, current, false); await saveSides(intent, persist); }
    validateSidecars(intent, intent.sidecars, false);
    if (current.length !== intent.sidecars.length || current.some((x, i) => x.path !== intent.sidecars![i].source.path || !sameContent(x, intent.sidecars![i].source))) throw new Error("Subtitles changed; review replacement.");
    if (!await verifyLibraryFile(intent.original, signal) || !await verifyLibraryFile(intent.candidate, signal)) throw new Error("Replacement source changed.");
    await ensureSafeDirectory(intent.backupRoot, intent.backupRoot, false);
    await fs.mkdir(intent.backupDirectory, { mode: 0o700 });
    await checkPrivateBackup(intent); await syncAnchorDirectory(intent.backupRoot);
    await checkpoint(intent, persist, "backup-directory-ready");
  }
  if (intent.phase === "backup-directory-ready") {
    await ensureSafeDirectory(intent.original.root, path.dirname(intent.original.path), false);
    await fs.mkdir(intent.move.directory, { mode: 0o700 });
    await privateDirectory(intent.move); await syncAnchorDirectory(path.dirname(intent.move.directory));
    await checkpoint(intent, persist, "holding-directory-ready");
  }
  if (intent.phase === "holding-directory-ready") {
    await checkPrivateBackup(intent);
    intent.backup = await copyProved(intent.original, intent.backupRoot, intent.backupPath, signal);
    await checkpoint(intent, persist, "backup-ready");
  }
  if (intent.phase === "backup-ready") {
    if (!intent.backup || !await verifyLibraryFile(intent.backup, signal)) throw new Error("Replacement backup changed.");
    await privateDirectory(intent.move);
    intent.preparedCandidate = await copyProved(intent.candidate, intent.original.root, intent.candidatePath, signal);
    await checkpoint(intent, persist, "candidate-ready");
  }
  if (intent.phase === "candidate-ready") {
    if (!intent.backup || !intent.preparedCandidate || !await verifyLibraryFile(intent.backup, signal) || !await verifyLibraryFile(intent.preparedCandidate, signal) || !await verifyLibraryFile(intent.original, signal)) throw new Error("Replacement proof changed.");
    if (!intent.sidecars) throw new Error("Subtitle intent missing.");
    await holdSidecars(intent, intent.sidecars, false, persist, signal);
    await requireOnlyRestoredSidecars(intent, [], signal);
    await checkpoint(intent, persist, "move-pending");
  }
  if (intent.phase === "move-pending") {
    await privateDirectory(intent.move);
    const held = { ...intent.original, path: intent.move.held };
    if (!await exists(intent.move.held)) {
      if (!await verifyLibraryFile(intent.original, signal)) throw new Error("Library original changed.");
      await requireOnlyRestoredSidecars(intent, [], signal);
      await fs.rename(intent.original.path, intent.move.held);
      await syncAnchorDirectory(intent.move.directory); await syncAnchorDirectory(path.dirname(intent.original.path));
    }
    if (!await verifyLibraryFile(held, signal)) throw new Error("Moved file differs from original; preserve it for review.");
    await checkpoint(intent, persist, "held");
  }
  if (intent.phase === "held") await checkpoint(intent, persist, "publish-pending");
  if (intent.phase === "publish-pending") {
    await privateDirectory(intent.move); await checkPrivateBackup(intent);
    await requireOnlyRestoredSidecars(intent, [], signal);
    if (!intent.sidecars) throw new Error("Subtitle intent missing.");
    for (const side of intent.sidecars) if (side.phase !== "held" || !side.backup || !await verifyLibraryFile(side.backup, signal) || !await verifyLibraryFile({ ...side.source, path: side.held }, signal)) throw new Error("Subtitle backup changed.");
    if (!intent.backup || !intent.preparedCandidate || !await verifyLibraryFile(intent.backup, signal) || !await verifyLibraryFile(intent.preparedCandidate, signal) || !await verifyLibraryFile({ ...intent.original, path: intent.move.held }, signal)) throw new Error("Replacement proof changed.");
    signal?.throwIfAborted();
    try { await fs.link(intent.candidatePath, intent.original.path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !await verifyLibraryFile({ ...intent.preparedCandidate, path: intent.original.path }, signal)) throw error;
    }
    await syncAnchorDirectory(path.dirname(intent.original.path));
    intent.installed = { ...intent.preparedCandidate, path: intent.original.path };
    if (!await verifyLibraryFile(intent.installed, signal)) throw new Error("Installed replacement did not verify.");
    await checkpoint(intent, persist, "installed");
  }
}

/** Restore the held predecessor without overwriting an unexpected destination. */
async function runRestore(intent: LibraryReplacementIntent, persist: PersistLibraryReplacement, signal?: AbortSignal): Promise<void> {
  validateReplacement(intent); signal?.throwIfAborted(); await privateDirectory(intent.move); await checkPrivateBackup(intent);
  if (!intent.backup || !intent.installed || !await verifyLibraryFile(intent.backup, signal) || !await verifyLibraryFile({ ...intent.original, path: intent.move.held }, signal)) throw new Error("Replacement backup needs review.");
  if (intent.phase === "restored") {
    if (!await verifyLibraryFile(intent.original, signal)) throw new Error("Restored library file changed.");
    if (!intent.sidecars) throw new Error("Subtitle intent missing.");
    validateSidecars(intent, intent.sidecars, false);
    for (const side of intent.sidecars) if (!side.backup || !await verifyLibraryFile(side.backup, signal) || !await verifyLibraryFile(side.source, signal)) throw new Error("Restored subtitle changed.");
    return;
  }
  if (intent.phase === "installed") {
    if (!intent.newSidecars) { intent.newSidecars = sidecarPlans(intent, await discoverSidecars(intent.original, signal), true); await saveSides(intent, persist); }
    await holdSidecars(intent, intent.newSidecars, true, persist, signal);
    await requireOnlyRestoredSidecars(intent, [], signal);
    await checkpoint(intent, persist, "restore-pending");
  }
  if (intent.phase === "restore-pending") {
    await requireOnlyRestoredSidecars(intent, [], signal);
    const heldInstalled = { ...intent.installed, path: intent.installedHoldPath };
    if (!await exists(intent.installedHoldPath)) {
      if (!await verifyLibraryFile(intent.installed, signal)) throw new Error("Installed replacement changed.");
      await fs.rename(intent.original.path, intent.installedHoldPath);
      await syncAnchorDirectory(intent.move.directory); await syncAnchorDirectory(path.dirname(intent.original.path));
    }
    if (!await verifyLibraryFile(heldInstalled, signal)) throw new Error("Moved replacement changed; preserve it for review.");
    await checkpoint(intent, persist, "installed-held");
  }
  if (intent.phase === "installed-held") await checkpoint(intent, persist, "restore-publish-pending");
  if (intent.phase === "restore-publish-pending") {
    signal?.throwIfAborted();
    if (!intent.sidecars) throw new Error("Subtitle intent missing.");
    await requireOnlyRestoredSidecars(intent, intent.sidecars, signal);
    try { await fs.link(intent.move.held, intent.original.path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !await verifyLibraryFile(intent.original, signal)) throw error;
    }
    await syncAnchorDirectory(path.dirname(intent.original.path));
    if (!await verifyLibraryFile(intent.original, signal)) throw new Error("Restored library file did not verify.");
    await restoreSidecars(intent, intent.sidecars, persist, signal);
    await checkpoint(intent, persist, "restored");
    return;
  }
  throw new Error("Replacement cannot be restored at this phase.");
}

/** Best-effort emergency rollback is no-clobber and retains the held inode. */
async function makeOriginalAvailable(intent: LibraryReplacementIntent): Promise<void> {
  await privateDirectory(intent.move);
  if (await exists(intent.original.path)) return;
  let subtitleHold = false;
  try { await requireOnlyRestoredSidecars(intent, [], undefined); } catch { subtitleHold = true; }
  if (subtitleHold && intent.installed && ["restore-pending", "installed-held", "restore-publish-pending"].includes(intent.phase)) {
    const replacement = { ...intent.installed, path: intent.installedHoldPath };
    if (await verifyLibraryFile(replacement)) {
      try { await fs.link(intent.installedHoldPath, intent.original.path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      await syncAnchorDirectory(path.dirname(intent.original.path));
      return;
    }
  }
  // A pathname substitution may have been moved instead of the expected inode.
  // Put that entry back if possible, retaining it in the private slot for review.
  let moved: LibraryCopy;
  try { moved = { root: intent.original.root, path: intent.move.held, proof: await captureLibraryFile(intent.original.root, intent.move.held) }; }
  catch { return; }
  try { await fs.link(intent.move.held, intent.original.path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  await syncAnchorDirectory(path.dirname(intent.original.path));
  if (!await verifyLibraryFile({ ...moved, path: intent.original.path })) throw new Error("Recovered library entry needs review.");
}

/** Return a substituted entry without adopting or deleting it. */
async function returnUnexpectedSidecars(intent: LibraryReplacementIntent): Promise<void> {
  await privateDirectory(intent.move);
  const originalVisible = await verifyLibraryFile(intent.original);
  const installedVisible = !!intent.installed && await verifyLibraryFile(intent.installed);
  const sides = originalVisible ? intent.sidecars : installedVisible ? intent.newSidecars : undefined;
  if (!sides) return;
  validateSidecars(intent, sides, installedVisible && !originalVisible);
  for (const side of sides) {
    if (await exists(side.source.path) || !await exists(side.held) || await verifyLibraryFile({ ...side.source, path: side.held })) continue;
    const moved = { root: side.source.root, path: side.held, proof: await captureLibraryFile(side.source.root, side.held) };
    try { await fs.link(side.held, side.source.path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    await syncAnchorDirectory(path.dirname(side.source.path));
    if (!await verifyLibraryFile({ ...moved, path: side.source.path })) throw new Error("Recovered subtitle needs review.");
  }
}

export async function replaceLibraryCopy(intent: LibraryReplacementIntent, persist: PersistLibraryReplacement, signal?: AbortSignal): Promise<void> {
  try { await runReplacement(intent, persist, signal); }
  catch (error) { try { await makeOriginalAvailable(intent); await returnUnexpectedSidecars(intent); } catch { /* retain the original error and all artifacts */ } throw error; }
}
export async function restoreLibraryCopy(intent: LibraryReplacementIntent, persist: PersistLibraryReplacement, signal?: AbortSignal): Promise<void> {
  try { await runRestore(intent, persist, signal); }
  catch (error) { try { await makeOriginalAvailable(intent); await returnUnexpectedSidecars(intent); } catch { /* retain the original error and all artifacts */ } throw error; }
}
