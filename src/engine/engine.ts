import { constants, promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { checkMediaProvider } from "../core/provider-check";
import { PutioApi, PutioRequestError } from "../core/api";
import { connectDevice } from "../core/device-auth";
import { DownloadQueue, DownloadRecovery, DownloadRuntime, downloadProcessInstance, recoverPublished, discardOwnedPartial, discardOwnedStage, releaseStageAnchor, releaseStagedAnchors, ensureSafeDirectory, pathIdentity, samePath } from "../core/downloads";
import { RuleScanner, safeName } from "../core/rules";
import { CredentialAdapter, SettingsStore, validSchedule } from "../core/settings";
import { AutoDownloadRule, DownloadJob, DownloadOptions, RemoteFile, Settings } from "../shared";
import { EngineClient, EngineCommand, EngineSnapshot } from "./contracts";
import { acquireStateLock } from "./state-lock";
import { storageStatus } from "./storage";
import { isMediaProviderInput, MediaEdit, MediaIdentity, MediaPreview, MediaProviderInput, MediaResult, MediaRule, isMediaRule, isMediaLanguage } from "../media";
import { isMediaVideo, searchMedia, planMedia } from "../core/media-metadata";
import { collectSubtitles } from "../core/media-subtitles";
import { ExistingMediaManager, type ExistingMediaReceipt } from "../core/existing-media";
import { verifyMediaFile, writeMediaNfo, companionProof } from "../core/media-files";
import { captureLibraryFile, findLibraryCopy, verifyLibraryFile, type LibraryCopy, type TrustedLibraryCandidate } from "../core/library-version-detection";
import { checkLibraryPlayback, compareLibraryVersions, fingerprintLibraryVideo, probeLibraryVideo, probeOriginalVideoPrefix, type LibraryVersionReason } from "../core/library-version-quality";
import { LibraryVersionCleanup, createCleanupReceipt, type CleanupDisposition, type CleanupReceipt } from "../core/library-version-cleanup";
import { planLibraryReplacement, replaceLibraryCopy, restoreLibraryCopy, type LibraryReplacementIntent } from "../core/library-version-replacement";
import type { LibraryCheck, LibraryVersionDecision } from "../library-version";

export interface QuiescentEngineOwner { close(): Promise<void> }
export class EngineStartupFailure extends Error {
  constructor(readonly owner: QuiescentEngineOwner, cause: unknown) {
    super("Engine startup failed while a file close remains uncertain; state ownership is held.", { cause });
  }
}
export interface EngineOptions {
  stateDirectory: string;
  credentials: CredentialAdapter;
  label?: string;
  apiBase?: string;
  transport?: typeof fetch;
  roots?: { id: string; label: string; path: string }[];
  stagingDirectory?: string;
  token?: string;
  now?: () => Date;
  downloadRuntime?: DownloadRuntime;
  stagedCloseAdapter?: import("../core/staged-delivery").CloseAdapter;
  mediaProviders?: MediaProviderInput;
  ffprobePath?: string;
  ffmpegPath?: string;
}
type FolderCleanup = { ancestry: string[]; ruleId?: string; ruleRoot?: string; extensions: string[]; minSizeBytes: number };
type StagingPolicy = { root: string; rootDev: string; rootIno: string; namespace: string; maxBytes: number; minimumFreeBytes: number };
type Description = { versionProtection?: boolean; versionAccount?: string; versionRequested?: string; versionRetainCloud?: boolean; versionRuleId?: string; versionCleanupRules?: string[]; versionCleanupManual?: "explicit" | "inherited"; versionCleanupKey?: string; versionRetained?: LibraryCopy; versionCandidate?: { original: LibraryCopy; dir: string; staged: boolean; discarded?: boolean }; versionReplacement?: LibraryReplacementIntent; mediaCanceled?: boolean; media?: MediaRule; mediaIdentity?: MediaIdentity; mediaDestination?: string; staging?: StagingPolicy; file: RemoteFile; dir: string; root: string; zip: boolean; cleanup: boolean; deleteSourceFolders?: boolean; folderCleanupKeep?: boolean; folderCleanup?: FolderCleanup; speedLimitBytesPerSecond?: number };
type FolderCandidate = { jobId: string; folderId: string; description: Description };
type Receipt = { fingerprint: string; jobId: string };
type StagingProbe = { root: string; rootDev: string; rootIno: string; name: string; owned?: { dev: string; ino: string } };
type LibraryRootIdentity = { path: string; dev: string; ino: string };
type State = { version: 1; libraryRootIdentities?: LibraryRootIdentity[]; existingMediaReceipts?: Record<string, ExistingMediaReceipt>; dismissedLists?: Record<string, { downloads: string[]; transfers: string[] }>; versionCleanups?: Record<string, CleanupReceipt>; stagingProbe?: StagingProbe; id: string; paused: boolean; stagingNotice?: string; jobs: DownloadJob[]; descriptions: Record<string, Description>; receipts: Record<string, Receipt>; recovery?: Record<string, DownloadRecovery> };
const id = (value: unknown): string => {
  if (typeof value !== "string" || !/^\d{1,20}$/.test(value)) throw new Error("Invalid remote ID.");
  return value;
};
const name = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim() || value.length > 255 || /[\x00-\x1f]/.test(value)) throw new Error("Invalid name.");
  return value;
};
export class ApplicationEngine implements EngineClient {
  private store: SettingsStore;
  private api: PutioApi;
  private queue: DownloadQueue;
  private scanner: RuleScanner;
  private allowed = new Map<string, string>();
  private stagingRoot?: string;
  private roots: { id: string; label: string; path: string; aliasPath?: string }[];
  private state: State = { version: 1, id: randomUUID(), paused: false, jobs: [], descriptions: {}, receipts: {} };
  private epoch = randomUUID();
  private revision = 0;
  private connection: EngineSnapshot["connection"] = { status: "disconnected" };
  private scanStatus = "idle";
  private libraryCheck?: LibraryCheck;
  private libraryCheckEmittedAt = 0;
  private listeners = new Set<(snapshot: EngineSnapshot) => void>();
  private timer?: NodeJS.Timeout;
  private nextRuns: Record<string, number> = {};
  private progressTimer?: NodeJS.Timeout;
  private writes: Promise<void> = Promise.resolve();
  private commands: Promise<unknown> = Promise.resolve();
  private enqueueWrites: Promise<unknown> = Promise.resolve();
  private accepting = false;
  private folderCandidates = new Map<string, FolderCandidate>();
  private folderDrain?: Promise<void>;
  private folderDrainRequested = false;
  private rulesGeneration = 0;
  private jobStates = "";
  private closed = false;
  private shutdownSignal = new AbortController();
  private pending = new Set<Promise<unknown>>();
  private releaseLock?: () => Promise<void>;
  private closing?: Promise<void>;
  private mediaPreviews = new Map<string, { jobId: string; proof: string; preview: MediaPreview }>();
  private existingMediaClaim?: string[];
  private mediaPathsOverlap(paths: string[]): boolean {
    if (!this.existingMediaClaim) return false;
    return paths.some(candidate => this.existingMediaClaim!.some(claimed => {
      if (samePath(candidate, claimed)) return true;
      if (!samePath(path.dirname(candidate), path.dirname(claimed))) return false;
      const a = path.parse(candidate).name.toLowerCase(), b = path.parse(claimed).name.toLowerCase();
      return a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
    }));
  }
  private existingMedia = new ExistingMediaManager({
    root: async id => {
      const configured = this.roots.length ? this.roots.find(root => root.id === id)?.path : id === "local-download" ? this.store.settings.downloadDirectory : undefined;
      if (!configured) throw new Error("The selected library root is unavailable.");
      const directory = await this.validateDirectory(configured);
      if (await this.rememberLibraryRoot(directory)) await this.persist();
      return directory;
    },
    providers: () => this.mediaProviders(), fetcher: (...args) => (this.options.transport ?? fetch)(...args), signal: this.shutdownSignal.signal,
    receipts: () => this.state.existingMediaReceipts ??= {}, persist: () => this.persist(),
    claim: async paths => {
      if (this.existingMediaClaim) throw new Error("Another media operation is active.");
      this.existingMediaClaim = paths;
      try {
        await this.enqueueWrites.catch(() => {});
        if (this.queue.jobs.some(job => {
          const source = this.state.descriptions[job.id];
          const involved = [job.destination, source?.mediaDestination, source?.versionCandidate?.original.path].filter((x): x is string => !!x);
          return this.mediaPathsOverlap(involved) && (!["completed", "canceled", "failed", "interrupted", "skipped"].includes(job.status) || this.mediaFlights.has(job.id) || this.versionTasks.has(job.id));
        })) throw new Error("Wait for the overlapping download or media edit to finish.");
      } catch (error) { this.existingMediaClaim = undefined; throw error; }
      return () => { this.existingMediaClaim = undefined; this.scheduleAutomaticMedia(); this.scheduleLibraryVersions(); };
    },
  });
  private mediaFlights = new Set<string>();
  private mediaControllers = new Map<string, AbortController>();
  private mediaTasks = new Map<string, Promise<unknown>>();
  private versionFlight?: Promise<void>;
  private cleanupFlight?: Promise<void>;
  private versionTasks = new Map<string, AbortController>();
  private versionRecovered = new Set<string>();
  private cleanupCheckAfter = 0;
  private versionPauseRequested = false;
  private versionPauseGeneration = 0;
  private cleanupSessionToken?: string;
  private versionCloudKeeps = new Set<string>();
  private readonly versionCleanup = new LibraryVersionCleanup({
    getAccount: async () => {
      const token = this.cleanupSessionToken;
      if (!token || token !== this.store.token) return;
      const account = await this.api.accountIdentity(this.shutdownSignal.signal);
      return this.store.token === token ? account : undefined;
    },
    getFile: async fileId => {
      try {
        const file = await this.api.getFile(id(fileId), this.shutdownSignal.signal);
        return file.isRegularFile ? file : { ...file, isShared: undefined };
      }
      catch (error) { if (error instanceof PutioRequestError && error.kind === "missing" && error.status === 404) return null; throw error; }
    },
    verifyLocal: async copy => {
      const root = await this.validateDirectory(copy.root);
      return samePath(root, copy.root) && await verifyLibraryFile(copy, this.shutdownSignal.signal);
    },
    allowed: receipt => this.allowVersionCleanup(receipt),
    persist: receipt => this.saveVersionCleanup(receipt),
    deleteFile: async fileId => {
      this.ensureOpen();
      if (this.state.paused || this.versionPauseRequested || this.versionTasks.size || !this.cleanupSessionToken || this.store.token !== this.cleanupSessionToken || this.versionCloudKeeps.has(fileId))
        throw new Error("Put.io removal authorization changed.");
      await this.api.deleteFile(id(fileId));
    },
  });
  private linkGeneration = 0;
  private linkAbort?: AbortController;
  private connectionBeforeLink: EngineSnapshot["connection"] = { status: "disconnected" };
  private constructor(private options: EngineOptions) {
    this.store = new SettingsStore(options.stateDirectory, options.credentials);
    this.api = new PutioApi(() => this.store.token, options.apiBase, options.transport, options.downloadRuntime);
    this.roots = options.roots ?? [];
    this.queue = new DownloadQueue(() => this.store.settings.parallelDownloads, () => { const changed = this.queueChanged(); void changed?.catch(() => {}); return changed; }, options.transport, () => this.persist(), () => this.store.settings.speedLimitBytesPerSecond, { runtime: options.downloadRuntime, stagingLimits: () => ({ maxBytes: this.store.settings.stagingMaxBytes, minimumFreeBytes: this.store.settings.stagingMinimumFreeBytes }), stagedCloseAdapter: options.stagedCloseAdapter });
    this.scanner = new RuleScanner(async (folder) => { const files = await this.api.listFiles(folder, this.shutdownSignal.signal); this.ensureOpen(); return files; }, async (file, dir, root, rule, ancestry) => {
      if (this.closed || this.state.paused) return;
      await this.enqueue({ file, dir, root, zip: false, cleanup: rule.deleteAfterDownload ?? this.store.settings.deleteAfterDownload, deleteSourceFolders: rule.deleteSourceFolders ?? this.store.settings.deleteSourceFolders, folderCleanupKeep: rule.deleteSourceFolders === false, folderCleanup: { ancestry, ruleId: rule.id, ruleRoot: rule.folderId, extensions: [...rule.extensions], minSizeBytes: rule.minSizeBytes }, speedLimitBytesPerSecond: rule.speedLimitBytesPerSecond ?? this.store.settings.speedLimitBytesPerSecond, media: rule.media ? structuredClone(rule.media) : undefined, versionProtection: rule.versionProtection, versionRuleId: rule.id, versionRetainCloud: rule.deleteAfterDownload === false });
    });
  }
  static async create(options: EngineOptions): Promise<ApplicationEngine> {
    if (!path.isAbsolute(options.stateDirectory)) throw new Error("State directory must be absolute.");
    await fs.mkdir(options.stateDirectory, { recursive: true });
    options = { ...options, stateDirectory: await fs.realpath(options.stateDirectory), roots: options.roots?.map(root => ({ ...root })) };
    const engine = new ApplicationEngine(options);
    engine.releaseLock = await acquireStateLock(options.stateDirectory);
    try {
    const ids = new Set<string>();
    for (const root of engine.roots) {
      if (!root.id || ids.has(root.id) || !root.label || !path.isAbsolute(root.path)) throw new Error("Invalid download roots.");
      ids.add(root.id);
      root.aliasPath = path.resolve(root.path);
      root.path = await fs.realpath(root.path);
      if (!(await fs.stat(root.path)).isDirectory()) throw new Error("Invalid download root.");
    }
    if (options.stagingDirectory !== undefined) {
      if (!path.isAbsolute(options.stagingDirectory)) throw new Error("Invalid staging directory.");
      engine.stagingRoot = await fs.realpath(options.stagingDirectory);
      if (process.platform === "win32" && engine.stagingRoot.startsWith("\\\\")) throw new Error("Staging must use engine-local storage.");
      await ensureSafeDirectory(engine.stagingRoot, engine.stagingRoot, false);
    }
    await engine.store.load();
    let stagingConfigurationChanged = false;
    if (engine.roots.length) {
      const previous = engine.store.settings.stagingDirectory, configured = engine.stagingRoot ?? "";
      if ((previous && (!configured || !samePath(previous, configured))) || (!previous && engine.store.settings.stageDownloads)) {
        engine.store.settings.stageDownloads = false; engine.store.settings.stagingDirectory = configured; stagingConfigurationChanged = true;
      } else if (configured && !previous) engine.store.settings.stagingDirectory = configured;
    }
    if (options.token !== undefined) engine.store.token = options.token;
    try {
      const loaded = JSON.parse(await fs.readFile(path.join(options.stateDirectory, "engine.json"), "utf8"));
      if (loaded.version !== 1 || typeof loaded.id !== "string" || typeof loaded.paused !== "boolean" || (loaded.stagingNotice !== undefined && (typeof loaded.stagingNotice !== "string" || loaded.stagingNotice.length > 300)) || !Array.isArray(loaded.jobs) || !loaded.descriptions || !loaded.receipts) throw new Error();
      engine.state = loaded;
    } catch (error: any) { if (error.code !== "ENOENT") throw new Error("Could not read engine state."); }
    if (stagingConfigurationChanged) {
      engine.state.stagingNotice = "The server staging directory changed. Staging is off; review the path and re-enable it for new downloads.";
    }
    if (!engine.roots.length) {
      for (const dir of [engine.store.settings.downloadDirectory, engine.store.settings.stagingDirectory, ...engine.store.rules.map(rule => rule.downloadDirectory)].filter(Boolean)) {
        const resolved = path.resolve(dir);
        const canonical = await fs.realpath(resolved).catch(() => resolved);
        engine.allowed.set(pathIdentity(resolved), canonical); engine.allowed.set(pathIdentity(canonical), canonical);
      }
    } else {
      for (const dir of [engine.store.settings.downloadDirectory, ...engine.store.rules.map(r => r.downloadDirectory)].filter(Boolean)) await engine.validateDirectory(dir);
    }
    // Older profiles have no volume identity yet. Capture available destinations during upgrade.
    const destinations = engine.roots.length ? engine.roots.map(root => root.path) : [engine.store.settings.downloadDirectory];
    for (const directory of destinations.filter(Boolean)) {
      if (engine.state.libraryRootIdentities?.some(root => samePath(root.path, directory))) continue;
      try { await engine.rememberLibraryRoot(directory); }
      catch { /* An offline destination remains unavailable until it can be verified. */ }
    }
    engine.state.recovery ??= {};
    engine.queue.recovery = engine.state.recovery;
    engine.queue.paused = true;
    const stagingProbeBlocked = !!engine.state.stagingProbe && !await engine.reconcileStagingProbe(false);
    const anchorReleases: { job: DownloadJob; recovery: DownloadRecovery }[] = [];
    const pendingMediaMoves: { job: DownloadJob; description: Description; recovery: DownloadRecovery }[] = [];
    const stageReleases: { job: DownloadJob; recovery: DownloadRecovery }[] = [];
    for (const job of engine.state.jobs) {
      if (!job || typeof job.id !== "string" || typeof job.fileId !== "string" || typeof job.destination !== "string" || typeof job.status !== "string") throw new Error("Invalid saved job.");
      delete job.cleanupPending;
      const description = engine.state.descriptions[job.id];
      if (job.status === "cleaning") { job.status = "completed"; job.error = "Downloaded locally; remote cleanup outcome is unknown."; }
      if (["downloading", "copying", "recovering", "finalizing", "restarting"].includes(job.status)) { job.status = "interrupted"; job.error = "Interrupted by engine restart; retry explicitly."; job.speed = 0; }
      let valid = false;
      const archivedVersion = job.status === "skipped" || (!!job.libraryVersion?.canDownload && !description?.versionCandidate);
      if (description) {
        try {
          if (!description.file || description.file.id !== job.fileId || typeof description.file.name !== "string" || typeof description.zip !== "boolean" || typeof description.cleanup !== "boolean") throw new Error();
          const originalRoot = description.root;
          const root = description.versionCandidate ? await engine.versionCandidateRoot(description, job.id) : await engine.validateDirectory(originalRoot);
          if (typeof description.dir !== "string" || !path.isAbsolute(description.dir)) throw new Error();
          const rel = path.relative(originalRoot, description.dir);
          if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error();
          const expected = path.join(await fs.realpath(root), rel, safeName(description.file.name));
          const savedRecovery = engine.state.recovery?.[job.id];
          if (!samePath(expected, archivedVersion && !description.versionCandidate ? description.versionRequested ?? "" : savedRecovery?.requestedDestination ?? job.destination)) throw new Error();
          if (!archivedVersion && !samePath(expected, job.destination)) {
            const destinationRel = path.relative(root, job.destination);
            if (!destinationRel || destinationRel === ".." || destinationRel.startsWith(`..${path.sep}`) || path.isAbsolute(destinationRel)) throw new Error();
            if (!description.mediaDestination || !samePath(description.mediaDestination, job.destination)) throw new Error();
          }
          if (savedRecovery?.mediaMove) { job.status = "needs-attention"; job.error = "Media edit was interrupted; inspect its saved copies."; }
          description.root = root; description.dir = path.join(root, rel);
          valid = true;
        } catch { delete engine.state.descriptions[job.id]; }
      }
      const recovery = engine.state.recovery[job.id];
      if (valid && description?.versionCandidate?.discarded) {
        engine.queue.jobs.push(job); continue;
      }
      if (archivedVersion) {
        if (!valid) { job.status = "needs-attention"; job.libraryVersion = { state: "needs-review", reason: "The saved library decision could not be verified." }; }
        engine.queue.jobs.push(job); continue;
      }
      if (recovery?.mediaMove) { job.status = "needs-attention"; job.error = "Media edit was interrupted; inspect its saved copies."; job.speed = 0; engine.queue.jobs.push(job); if (valid && description) pendingMediaMoves.push({ job, description, recovery }); continue; }
      if (valid && recovery?.mediaRenamed && recovery.delivery) {
        try { await verifyMediaFile(description.root, job.destination, recovery); job.status = "completed"; job.error = undefined; }
        catch { job.status = "needs-attention"; job.error = "Published media could not be verified."; }
        engine.queue.jobs.push(job); continue;
      }
      const releasePending = !!recovery?.delivery && (!!recovery.delivery.destinationAnchorRelease || !!recovery.delivery.retiredDestinations?.some(item => item.release) || (!!recovery.delivery.stageAnchorRelease && recovery.finalization?.phase !== "published"));
      if (recovery?.delivery && !releasePending) delete job.verification;
      const stagingBlockedByClose = !!recovery?.delivery && engine.queue.hasUncertainOpen();
      let stagingValid = !(stagingProbeBlocked && !!recovery?.delivery) && !stagingBlockedByClose;
      if (valid && stagingValid) { try { await engine.validateStagingDescription(description, recovery); } catch { stagingValid = false; } }
      const closeOwner = recovery?.closeUncertainProcess;
      const previousProcess = valid && typeof closeOwner === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(closeOwner) && closeOwner !== downloadProcessInstance;
      if (previousProcess && recovery) {
        delete recovery.closeUncertainProcess;
        job.status = recovery.intent === "run" ? "needs-attention" : "interrupted";
        job.error = recovery.intent === "run" ? "Download file needs an explicit retry." : undefined;
      } else if (closeOwner !== undefined) { job.status = "needs-attention"; job.error = "Download file could not be safely closed."; job.speed = 0; }
      if (recovery?.delivery && releasePending) {
        if (valid && stagingValid && ["completed", "unverified", "canceled", "needs-attention"].includes(job.status) && recovery.closeUncertainProcess === undefined) anchorReleases.push({ job, recovery });
        else { job.status = "needs-attention"; job.error = "Saved staging anchor release requires attention."; }
        engine.queue.jobs.push(job); continue;
      }
      if (valid && stagingValid && recovery?.delivery?.stageAnchorRelease && recovery.closeUncertainProcess === undefined) stageReleases.push({ job, recovery });
      if (closeOwner === undefined && recovery?.finalization && ["interrupted", "needs-attention", "completed", "unverified"].includes(job.status)) {
        if (valid && stagingValid) await recoverPublished(job, description.root, recovery, (_role, handle, settlement) => engine.queue.retainUncertain(job.id, handle, settlement), options.stagedCloseAdapter);
        else { job.status = "needs-attention"; job.error = "Published destination could not be verified."; job.speed = 0; }
        if (valid && stagingValid && recovery.delivery && ["completed", "unverified"].includes(job.status)) {
          recovery.delivery.phase = "stage-cleanup-pending";
          try { if (!recovery.delivery.stageAnchorRelease) await discardOwnedStage(recovery, (_role, handle, settlement) => engine.queue.retainUncertain(job.id, handle, settlement), options.stagedCloseAdapter); job.stagingWarning = undefined; }
          catch (error) { if (await engine.queue.retainCloseError(job.id, error)) throw error; job.stagingWarning = "The verified output is safe, but its staged copy could not be removed."; }
        }
      }
      const invalidWaiting = job.status === "waiting" && (!valid || !recovery || recovery.version !== 1 || !["run", "paused", "canceled"].includes(recovery.intent) || !Number.isSafeInteger(recovery.retryCount) || (recovery.retryCount ?? 0) < 1 || typeof recovery.retryAt !== "string" || !Number.isFinite(Date.parse(recovery.retryAt)) || recovery.retryAt !== job.retryAt);
      if (invalidWaiting) {
        job.status = "interrupted"; job.error = "Saved recovery state requires attention."; job.speed = 0;
      }
      if (valid && stagingValid && ["interrupted", "paused", "canceled", "waiting"].includes(job.status) && recovery?.intent === "canceled" && recovery.closeUncertainProcess === undefined && !recovery.finalization) {
        job.status = "canceled"; job.speed = 0;
        try { await discardOwnedPartial(job, description.root, recovery, (_role, handle, settlement) => engine.queue.retainUncertain(job.id, handle, settlement), options.stagedCloseAdapter); if (recovery.delivery) await discardOwnedStage(recovery, (_role, handle, settlement) => engine.queue.retainUncertain(job.id, handle, settlement), options.stagedCloseAdapter); job.bytesReceived = 0; job.error = undefined; }
        catch (error) { if (await engine.queue.retainCloseError(job.id, error)) throw error; if (recovery.delivery) job.status = "needs-attention"; job.error = "Canceled partial could not be safely removed."; }
      }
      if (valid && stagingValid && ["interrupted", "waiting"].includes(job.status) && recovery?.intent === "paused" && recovery.closeUncertainProcess === undefined && !recovery.finalization) {
        job.status = "paused"; job.error = undefined;
      }
      if (valid && stagingValid && !invalidWaiting && job.status === "interrupted" && recovery?.intent === "run" && recovery.closeUncertainProcess === undefined && !recovery.finalization) {
        job.status = engine.state.paused ? "paused" : "queued"; job.error = undefined;
      }
      if (job.status === "queued" && !valid) { job.status = "interrupted"; job.error = "Saved job destination is no longer allowed."; }
      if (!stagingValid) { job.status = "needs-attention"; job.error = stagingBlockedByClose ? "A staged file close is unresolved; exit the engine if it cannot be reconciled." : "Saved staging configuration or recovery requires attention."; job.speed = 0; }
      if (valid && stagingValid) {
        engine.queue.restore(job, description.root, engine.source(description), engine.cleanup(description, job.id), description.zip ? "zip" : "file", engine.sourceIdentity(description));
        if (recovery?.delivery && recovery.closeUncertainProcess === undefined && !job.stagingWarning && ((["completed", "unverified"].includes(job.status) && (!recovery.cleanup || recovery.cleanup.phase !== "in-flight")) || (job.status === "canceled" && recovery.intent === "canceled" && !recovery.finalization && !job.error))) anchorReleases.push({ job, recovery });
      }
      else engine.queue.jobs.push(job);
    }
    if (stagingProbeBlocked) {
      engine.store.settings.stageDownloads = false; stagingConfigurationChanged = true;
      engine.state.stagingNotice = "A previous staging directory check requires inspection. Staging is off.";
      for (const job of engine.queue.jobs) if (engine.state.recovery?.[job.id]?.delivery && !["completed", "unverified", "canceled"].includes(job.status)) { job.status = "needs-attention"; job.error = "A staging directory check requires inspection."; job.speed = 0; }
    }
    await engine.persist();
    for (const { job, description, recovery } of pendingMediaMoves) {
      if (engine.state.paused || recovery.intent !== "run") continue;
      try { await engine.finishMediaMove(job, description, recovery, description.root); job.status = "completed"; job.error = undefined; await engine.persist(); }
      catch { job.status = "needs-attention"; job.error = "Media edit requires recovery review."; await engine.persist(); }
    }
    for (const { job, recovery } of stageReleases) {
      if (anchorReleases.some(item => item.job.id === job.id)) continue;
      try { await releaseStageAnchor(recovery, () => engine.persist(), (_role, handle, settlement) => engine.queue.retainUncertain(job.id, handle, settlement), options.stagedCloseAdapter); job.stagingWarning = undefined; }
      catch (error) { if (await engine.queue.retainCloseError(job.id, error)) throw error; job.status = "needs-attention"; job.error = "Staging anchor cleanup requires attention."; await engine.persist(); }
    }
    for (const { job, recovery } of anchorReleases) {
      try { await releaseStagedAnchors(job, recovery, () => engine.persist(), (_role, handle, settlement) => engine.queue.retainUncertain(job.id, handle, settlement), options.stagedCloseAdapter); }
      catch (error) { if (await engine.queue.retainCloseError(job.id, error)) throw error; job.status = "needs-attention"; job.error = "Staging anchor cleanup requires attention."; await engine.persist(); }
    }
    if (stagingConfigurationChanged) await engine.store.save();
    engine.queue.paused = engine.state.paused;
    engine.queue.pump();
    engine.scheduleAutomaticMedia();
    engine.scheduleLibraryVersions();
    engine.resetTimer();
    if (engine.store.token) {
      engine.connection = { status: "checking" };
      void engine.api.validateToken(engine.store.token).then(() => { if (!engine.closed) { engine.connection = { status: "connected" }; engine.emit(); } }, () => { if (!engine.closed) { engine.connection = { status: "error", message: "Could not validate the saved account." }; engine.emit(); } });
    }
    return engine;
    } catch (error) {
      if (engine.queue.hasUncertainOpen()) {
        engine.closed = true; engine.queue.paused = true;
        throw new EngineStartupFailure({ close: () => engine.close() }, error);
      }
      await engine.releaseLock?.(); throw error;
    }
  }
  private ensureOpen() { if (this.closed) throw new Error("Engine is closed."); }
  private track<T>(work: Promise<T>): Promise<T> { this.pending.add(work); void work.then(() => this.pending.delete(work), () => this.pending.delete(work)); return work; }
  allowDirectory(dir: string) { if (this.roots.length || !path.isAbsolute(dir)) throw new Error("Directory selection is unavailable."); const resolved = path.resolve(dir); const canonical = realpathSync.native(resolved); this.allowed.set(pathIdentity(resolved), canonical); this.allowed.set(pathIdentity(canonical), canonical); }
  private async rememberLibraryRoot(directory: string): Promise<boolean> {
    const current = await fs.lstat(directory, { bigint: true });
    if (!current.isDirectory() || current.isSymbolicLink() || !samePath(await fs.realpath(directory), directory))
      throw new Error("The selected library folder is unavailable.");
    const roots = this.state.libraryRootIdentities ??= [];
    const saved = roots.find(root => samePath(root.path, directory));
    if (saved) {
      if (saved.dev !== String(current.dev) || saved.ino !== String(current.ino))
        throw new Error("The library destination changed. Reconnect the original storage or choose a new destination in Settings.");
      return false;
    }
    roots.push({ path: directory, dev: String(current.dev), ino: String(current.ino) });
    return true;
  }
  private async validateDirectory(value: unknown): Promise<string> {
    if (typeof value !== "string" || !path.isAbsolute(value)) throw new Error("Choose an allowed download directory.");
    const dir = path.resolve(value);
    if (!this.roots.length) {
      const canonical = this.allowed.get(pathIdentity(dir));
      if (!canonical) throw new Error("Choose a directory using the directory picker.");
      if (!samePath(await fs.realpath(dir), canonical)) throw new Error("Unsafe download root.");
      await ensureSafeDirectory(canonical, canonical);
      return canonical;
    }
    const contained = (base: string) => { const rel = path.relative(base, dir); return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
    const root = this.roots.find(r => contained(r.path) || (r.aliasPath && contained(r.aliasPath)));
    if (!root) throw new Error("Download directory is outside configured roots.");
    const relative = path.relative(contained(root.path) ? root.path : root.aliasPath!, dir);
    const rootStat = await fs.lstat(root.path);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || !samePath(await fs.realpath(root.path), root.path)) throw new Error("Unsafe download root.");
    let current = root.path;
    for (const part of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Unsafe download directory.");
    }
    return path.join(root.path, relative);
  }
  private async reconcileStagingProbe(persist: boolean): Promise<boolean> {
    const probe = this.state.stagingProbe;
    if (!probe) return true;
    try {
      if (!path.isAbsolute(probe.root) || !/^\.putio-probe-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(probe.name) || !/^\d+$/.test(probe.rootDev) || !/^\d+$/.test(probe.rootIno)) return false;
      const authorized = this.roots.length ? this.stagingRoot : await this.validateDirectory(probe.root);
      if (!authorized || !samePath(authorized, probe.root)) return false;
      await ensureSafeDirectory(probe.root, probe.root, false);
      const root = await fs.lstat(probe.root, { bigint: true });
      if (String(root.dev) !== probe.rootDev || String(root.ino) !== probe.rootIno) return false;
      const candidate = path.join(probe.root, probe.name);
      const stat = await fs.lstat(candidate, { bigint: true }).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
      if (stat) {
        if (!probe.owned || !stat.isDirectory() || stat.isSymbolicLink() || String(stat.dev) !== probe.owned.dev || String(stat.ino) !== probe.owned.ino) return false;
        await fs.rmdir(candidate);
      }
      delete this.state.stagingProbe;
      if (persist) await this.persist();
      return true;
    } catch { return false; }
  }
  private async verifyStagingWritable(root: string): Promise<void> {
    if (!await this.reconcileStagingProbe(true)) throw new Error("A previous staging check requires inspection.");
    await ensureSafeDirectory(root, root, false);
    const rootStat = await fs.lstat(root, { bigint: true });
    const probe: StagingProbe = { root, rootDev: String(rootStat.dev), rootIno: String(rootStat.ino), name: `.putio-probe-${randomUUID()}` };
    this.state.stagingProbe = probe; await this.persist();
    let created = false;
    try {
      await ensureSafeDirectory(root, root, false);
      const currentRoot = await fs.lstat(root, { bigint: true });
      if (String(currentRoot.dev) !== probe.rootDev || String(currentRoot.ino) !== probe.rootIno) throw new Error("Unsafe staging root.");
      const candidate = path.join(root, probe.name); await fs.mkdir(candidate, { mode: 0o700 }); created = true;
      const stat = await fs.lstat(candidate, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe staging check.");
      probe.owned = { dev: String(stat.dev), ino: String(stat.ino) }; await this.persist();
      if (!await this.reconcileStagingProbe(true)) throw new Error("Staging check could not be safely removed.");
    } catch (error) {
      if (!created && (error as NodeJS.ErrnoException).code !== "EEXIST") { delete this.state.stagingProbe; await this.persist(); }
      throw new Error("Could not verify that the staging directory is writable; inspect its permissions.");
    }
  }
  private async validateStagingDescription(d: Description, record?: DownloadRecovery): Promise<void> {
    const staged = d.staging, delivery = record?.delivery;
    if (!staged && !delivery) return;
    if (!staged || !delivery || typeof staged.root !== "string" || !path.isAbsolute(staged.root) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(this.state.id) || staged.namespace !== `.putio-${this.state.id}` || !Number.isSafeInteger(staged.maxBytes) || staged.maxBytes <= 0 || !Number.isSafeInteger(staged.minimumFreeBytes) || staged.minimumFreeBytes < 0) throw new Error("Saved staging policy requires attention.");
    const allowed = this.roots.length ? this.stagingRoot : await this.validateDirectory(staged.root);
    if (!allowed || !samePath(allowed, staged.root) || !samePath(await fs.realpath(staged.root), staged.root)) throw new Error("Saved staging directory is no longer authorized.");
    await ensureSafeDirectory(staged.root, staged.root, false);
    const stageStat = await fs.lstat(staged.root, { bigint: true });
    if (!/^\d+$/.test(staged.rootDev) || !/^\d+$/.test(staged.rootIno) || String(stageStat.dev) !== staged.rootDev || String(stageStat.ino) !== staged.rootIno) throw new Error("Saved staging root was replaced.");
    const within = (base: string, value: string) => { const rel = path.relative(base, value); return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
    if (within(staged.root, d.dir) || within(d.dir, staged.root)) throw new Error("Saved staging directory conflicts with its destination.");
    if (!samePath(delivery.root, staged.root) || delivery.rootDev !== staged.rootDev || delivery.rootIno !== staged.rootIno || delivery.namespace !== staged.namespace || delivery.maxBytes !== staged.maxBytes || delivery.minimumFreeBytes !== staged.minimumFreeBytes || !/^\.putio-[0-9a-f-]+\.download$/i.test(delivery.name) || !["downloading-stage", "stage-ready", "copying", "destination-prepared", "published", "stage-cleanup-pending"].includes(delivery.phase)) throw new Error("Saved staging recovery requires attention.");
    if (delivery.owned && (!/^\d+$/.test(delivery.owned.dev) || !/^\d+$/.test(delivery.owned.ino) || delivery.owned.anchor?.name !== `${delivery.name}.anchor` || delivery.owned.anchor.namespace !== undefined)) throw new Error("Saved staging ownership requires attention.");
    if (record?.owned && (!/^\d+$/.test(record.owned.dev) || !/^\d+$/.test(record.owned.ino) || record.owned.anchor?.name !== `${record.partial}.anchor` || record.owned.anchor.namespace !== delivery.namespace)) throw new Error("Saved destination ownership requires attention.");
    if ((delivery.stageAnchorRelease !== undefined && (!delivery.owned || !["pending", "released"].includes(delivery.stageAnchorRelease))) || (delivery.destinationAnchorRelease !== undefined && (!record?.owned || !["pending", "released"].includes(delivery.destinationAnchorRelease)))) throw new Error("Saved anchor release requires attention.");
    if (delivery.retiredDestinations !== undefined && (!Array.isArray(delivery.retiredDestinations) || delivery.retiredDestinations.some(item => !item || !/^\.putio-[0-9a-f-]+\.download$/i.test(item.name) || !/^\d+$/.test(item.owned?.dev ?? "") || !/^\d+$/.test(item.owned?.ino ?? "") || item.owned?.anchor?.name !== `${item.name}.anchor` || item.owned.anchor.namespace !== delivery.namespace || (item.release !== undefined && !["pending", "released"].includes(item.release))))) throw new Error("Saved retired destination ownership requires attention.");
    const retiredNames = delivery.retiredDestinations?.map(item => item.name) ?? [];
    if (new Set(retiredNames).size !== retiredNames.length || retiredNames.includes(record?.partial ?? "")) throw new Error("Saved retired destination ownership requires attention.");
    if (!delivery.destinationAnchorRelease && !delivery.retiredDestinations?.some(item => item.release)) {
      const { verifyArtifactAnchor } = await import("../core/staged-delivery.js");
      if (delivery.owned && !delivery.stageAnchorRelease) await verifyArtifactAnchor({ root: path.join(delivery.root, delivery.namespace), name: delivery.name, owned: delivery.owned });
      if (record?.owned) await verifyArtifactAnchor({ root: d.dir, name: record.partial, owned: record.owned });
      for (const retired of delivery.retiredDestinations ?? []) await verifyArtifactAnchor({ root: d.dir, name: retired.name, owned: retired.owned });
    }
    if (delivery.zipContentsVerified !== undefined && typeof delivery.zipContentsVerified !== "boolean") throw new Error("Saved staging evidence requires attention.");
    if (["destination-prepared", "published", "stage-cleanup-pending"].includes(delivery.phase) && (!record?.finalization || !record.owned || record.owned.dev !== record.finalization.dev || record.owned.ino !== record.finalization.ino)) throw new Error("Saved staging finalization requires attention.");
    if (["stage-ready", "copying", "destination-prepared", "published", "stage-cleanup-pending"].includes(delivery.phase)) {
      const source = record?.source;
      if (!source || source.id !== d.file.id || source.kind !== (d.zip ? "zip" : "file") || !Number.isSafeInteger(delivery.length) || delivery.length! < 0 || !/^[0-9a-f]{64}$/i.test(delivery.sha256 ?? "") || !["verified", "unverified"].includes(delivery.verification ?? "") || (source.expectedBytes !== undefined && (!Number.isSafeInteger(source.expectedBytes) || source.expectedBytes < 0 || source.expectedBytes !== delivery.length)) || (delivery.verification === "verified" && source.expectedBytes === undefined) || (source.sha1 !== undefined && !/^[0-9a-f]{40}$/i.test(source.sha1)) || (source.crc32 !== undefined && !/^[0-9a-f]{8}$/i.test(source.crc32))) throw new Error("Saved staging evidence requires attention.");
    }
  }
  private sourceIdentity(d: Description) { return (signal: AbortSignal) => this.api.getFile(d.file.id, signal); }
  private source(d: Description) { return async (signal: AbortSignal) => {
    if (d.zip) return this.api.zipSource(d.file.id, 120, 1000, signal);
    const file = await this.api.getFile(d.file.id, signal);
    const url = await this.api.downloadUrl(d.file.id, signal);
    return { url, file, ...(file.sizeKnown ? { expectedBytes: file.size } : {}), crc32: file.crc32, sha1: file.sha1 };
  }; }
  private cleanup(d: Description, jobId: string) {
    if (d.versionCandidate || !d.cleanup) return undefined;
    return async () => {
      this.ensureOpen(); await this.api.deleteFile(d.file.id); this.ensureOpen();
      if (d.deleteSourceFolders && !d.file.isFolder && !d.zip && d.folderCleanup) {
        let pending = false;
        for (const folderId of [...d.folderCleanup.ancestry].reverse()) {
          if (folderId !== "0" && folderId !== d.folderCleanup.ruleRoot) { this.folderCandidates.set(`${jobId}:${folderId}`, { jobId, folderId, description: d }); pending = true; }
        }
        return pending;
      }
      return false;
    };
  }
  private versionCleanupKey(account: string, fileId: string): string {
    return JSON.stringify([account, fileId]);
  }
  private versionCleanupDisplay(receipt: CleanupReceipt): NonNullable<LibraryVersionDecision["cleanup"]> {
    const states = { pending: "scheduled", held: "held", "in-flight": "unknown", canceled: "kept", removed: "removed" } as const;
    return { state: states[receipt.state], dueAt: new Date(receipt.dueAt).toISOString() };
  }
  private async saveVersionCleanup(receipt: CleanupReceipt): Promise<void> {
    const entries = this.state.versionCleanups ??= {};
    const key = this.versionCleanupKey(receipt.accountId, receipt.source.id);
    const previous = entries[key];
    if (previous?.state === receipt.state && previous.reason === receipt.reason && previous.dueAt === receipt.dueAt) return;
    entries[key] = receipt;
    try { await this.persist(); }
    catch (error) { if (previous) entries[key] = previous; else delete entries[key]; throw error; }
    this.emit();
  }
  private async allowVersionCleanup(receipt: CleanupReceipt): Promise<boolean> {
    if (this.closed || this.state.paused || this.versionPauseRequested || this.versionTasks.size || !this.store.token || this.versionCloudKeeps.has(receipt.source.id)) return false;
    const explicitlyKept = Object.values(this.state.descriptions).some(source => source.versionRetainCloud &&
      source.file.id === receipt.source.id && (!source.versionAccount || source.versionAccount === receipt.accountId));
    if (explicitlyKept) return false;
    const key = this.versionCleanupKey(receipt.accountId, receipt.source.id);
    const descriptions = this.queue.jobs.flatMap(job => {
      const source = this.state.descriptions[job.id];
      return source?.versionCleanupKey === key && source.versionAccount === receipt.accountId &&
        job.status === "skipped" && source.file.id === receipt.source.id ? [source] : [];
    });
    if (!descriptions.length || descriptions.some(source => source.versionRetainCloud)) return false;
    return descriptions.some(source => {
      if (!source.versionProtection) return false;
      if (source.versionCleanupManual === "explicit" || (source.versionCleanupManual === "inherited" && this.store.settings.deleteAfterDownload)) return true;
      const ruleIds = source.versionCleanupRules ?? (source.versionRuleId && source.cleanup ? [source.versionRuleId] : []);
      return this.store.rules.some(rule => ruleIds.includes(rule.id) && rule.versionProtection === true && (rule.deleteAfterDownload ?? this.store.settings.deleteAfterDownload));
    });
  }
  private scheduleVersionCleanup(now: number): void {
    if (this.closed || this.state.paused || this.versionPauseRequested || this.cleanupFlight || this.versionTasks.size || now < this.cleanupCheckAfter) return;
    const due = Object.values(this.state.versionCleanups ?? {}).filter(receipt =>
      receipt && ["pending", "held", "in-flight"].includes(receipt.state) &&
      Number.isFinite(receipt.dueAt) && receipt.dueAt <= now);
    if (!due.length) return;
    this.cleanupCheckAfter = now + 60000;
    this.cleanupSessionToken = this.store.token;
    const task = (async () => {
      for (const receipt of due) {
        if (this.closed || this.state.paused || this.versionPauseRequested) return;
        await this.versionCleanup.process(receipt, now);
      }
    })();
    this.cleanupFlight = task;
    void this.track(task).catch(() => {}).finally(() => {
      if (this.cleanupFlight === task) { this.cleanupFlight = undefined; this.cleanupSessionToken = undefined; this.scheduleLibraryVersions(); }
    });
  }
  private linkVersionCleanup(source: Description, copy: LibraryCopy, disposition: CleanupDisposition, policy = source): void {
    if (!source.versionAccount || (!policy.cleanup && !policy.versionRetainCloud)) return;
    if (policy.cleanup && !policy.versionRetainCloud && policy.versionRuleId) {
      const rules = source.versionCleanupRules ??= [];
      if (!rules.includes(policy.versionRuleId) && rules.length < 128) rules.push(policy.versionRuleId);
    }
    if (policy.cleanup && !policy.versionRetainCloud && !policy.versionRuleId)
      source.versionCleanupManual = policy.versionCleanupManual ?? "inherited";
    const key = this.versionCleanupKey(source.versionAccount, source.file.id);
    const entries = this.state.versionCleanups ??= {};
    if (!entries[key] && policy.cleanup && !policy.versionRetainCloud && !this.versionCloudKeeps.has(source.file.id)) {
      const file = source.file.isRegularFile ? source.file : { ...source.file, isShared: undefined };
      entries[key] = createCleanupReceipt(source.versionAccount, file, copy, this.now(), disposition);
    }
    if (entries[key] || policy.versionRetainCloud) source.versionCleanupKey = key;
  }
  private async versionWorkspace(libraryRoot: string, create: boolean): Promise<string> {
    const workspace = path.join(this.options.stateDirectory, "library-version-files");
    const mayOverlap = (a: string, b: string) => {
      const relative = path.relative(a, b);
      return !relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
    };
    for (const root of [libraryRoot, ...this.roots.map(item => item.path), this.store.settings.downloadDirectory].filter(Boolean)) {
      if (mayOverlap(root, workspace) || mayOverlap(workspace, root)) throw new Error("Protected version storage overlaps the library.");
    }
    if (create) {
      try { await fs.mkdir(workspace, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    await ensureSafeDirectory(this.options.stateDirectory, workspace, false);
    const stat = await fs.lstat(workspace);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 ||
        (typeof process.getuid === "function" && stat.uid !== process.getuid())))) throw new Error("Protected version storage is unavailable.");
    return workspace;
  }
  private async versionCandidateRoot(source: Description, jobId: string): Promise<string> {
    const candidate = source.versionCandidate;
    if (!candidate || !/^[0-9a-f-]{36}$/i.test(jobId)) throw new Error("Saved version candidate is invalid.");
    const libraryRoot = await this.validateDirectory(candidate.original.root);
    const workspace = await this.versionWorkspace(libraryRoot, false);
    if (!samePath(workspace, source.root) || !samePath(path.join(workspace, jobId), source.dir)) throw new Error("Saved version candidate is outside protected storage.");
    return workspace;
  }
  private libraryIdentityMatches(first?: MediaIdentity, second?: MediaIdentity): boolean {
    return !!first && !!second && first.kind === second.kind && first.tmdbId === second.tmdbId &&
      (first.kind === "movie" || (first.season === second.season && first.episode === second.episode));
  }
  private versionHistory(source: Description, identity?: MediaIdentity): TrustedLibraryCandidate[] {
    const candidates: TrustedLibraryCandidate[] = [];
    for (const job of [...this.queue.jobs].reverse()) {
      const previous = this.state.descriptions[job.id], record = this.state.recovery?.[job.id];
      if (!previous || !record || previous.zip || job.status !== "completed") continue;
      const installed = previous.versionReplacement?.phase === "installed" ? previous.versionReplacement.installed : undefined;
      if (previous.versionCandidate && !installed) continue;
      const root = installed?.root ?? previous.root;
      if (!samePath(root, source.root)) continue;
      const match = installed?.identity ?? job.media?.identity ?? previous.mediaIdentity;
      const accountMatches = !!source.versionAccount && previous.versionAccount === source.versionAccount;
      if (!this.libraryIdentityMatches(identity, match) &&
          !(source.file.sha1 && source.file.sha1.toLowerCase() === record.source?.sha1?.toLowerCase()) &&
          !(source.file.id === job.fileId && accountMatches)) continue;
      const p = installed?.proof;
      candidates.push({ path: installed?.path ?? job.destination, root, managedJobId: job.id, identity: match,
        source: record.source, finalization: p ? { phase: "published", verification: "verified", ...p } : record.finalization, accountMatches });
      if (candidates.length === 20) break;
    }
    return candidates;
  }
  private versionReason(reason: LibraryVersionReason): string {
    return ({
      "probe-unavailable": "The video streams could not be verified.",
      "edition-uncertain": "The title or edition could not be confirmed.",
      "runtime-differs": "The runtimes differ.",
      "suspected-upscale": "The incoming release may be an upscale.",
      "playback-incompatible": "The playback formats need review.",
      "video-tradeoff": "The video formats or color settings differ.",
      "tracks-differ": "Audio, subtitle, or accessibility tracks differ.",
      "higher-resolution": "The incoming copy has higher verified resolution.",
      "lower-resolution": "The library has higher verified resolution.",
      "better-audio": "The incoming copy has better audio with the same video stream.",
      "worse-audio": "The library copy has better audio with the same video stream.",
      "equivalent": "The library has an equivalent version.",
      "quality-uncertain": "Neither version has a verified advantage.",
    } as const)[reason];
  }
  private async saveSkippedVersion(source: Description, jobId: string, decision: LibraryVersionDecision,
    receipt?: { requestId: string; fingerprint: string }, copy?: LibraryCopy, disposition?: CleanupDisposition): Promise<string> {
    const job: DownloadJob = {
      id: jobId, fileId: source.file.id, name: source.file.name, destination: copy?.path ?? source.versionRequested!,
      status: disposition ? "skipped" : "needs-attention", bytesReceived: 0, totalBytes: source.file.size, speed: 0,
      totalKnown: source.file.sizeKnown, addedAt: new Date(this.now()).toISOString(), libraryVersion: decision,
    };
    if (disposition) job.completedAt = job.addedAt;
    this.queue.jobs.push(job);
    this.state.descriptions[jobId] = source;
    const existingCleanupKeys = new Set(Object.keys(this.state.versionCleanups ?? {}));
    if (copy && disposition) { source.versionRetained = copy; this.linkVersionCleanup(source, copy, disposition); }
    if (receipt) this.state.receipts[receipt.requestId] = { fingerprint: receipt.fingerprint, jobId };
    try { await this.persist(); }
    catch (error) {
      this.queue.jobs.splice(this.queue.jobs.indexOf(job), 1);
      delete this.state.descriptions[jobId];
      if (receipt) delete this.state.receipts[receipt.requestId];
      if (source.versionCleanupKey && !existingCleanupKeys.has(source.versionCleanupKey)) delete this.state.versionCleanups?.[source.versionCleanupKey];
      throw error;
    }
    this.emit();
    return jobId;
  }
  private async inspectLibraryVersion(source: Description, jobId: string,
    receipt?: { requestId: string; fingerprint: string }, explicit = false): Promise<string | undefined> {
    if (source.zip || !isMediaVideo(source.file.name) || (!source.versionProtection && !source.versionRetainCloud)) return;
    const signal = AbortSignal.any([this.shutdownSignal.signal, AbortSignal.timeout(60000)]);
    source.versionRequested = path.join(source.dir, safeName(source.file.name));
    const tokenAtStart = this.store.token;
    source.versionAccount = await this.api.accountIdentity(signal).catch(() => undefined);
    if (source.versionRetainCloud) {
      const entries = Object.values(this.state.versionCleanups ?? {}).filter(entry => entry.source.id === source.file.id &&
        (!source.versionAccount || entry.accountId === source.versionAccount));
      for (const entry of entries) {
        this.versionCloudKeeps.add(source.file.id);
        await this.versionCleanup.keep(entry);
      }
    }
    if (!source.versionProtection) return;
    try {
      const refreshed = await this.api.getFile(source.file.id, signal);
      if (refreshed.id === source.file.id && !refreshed.isFolder && refreshed.name === source.file.name) source.file = refreshed;
    } catch { /* The original file remains eligible for the ordinary download path. */ }
    let identity: MediaIdentity | undefined;
    const token = this.mediaProviders().tmdbToken;
    if (token) {
      const result = await searchMedia(source.file.name, token, this.options.transport ?? fetch, signal).catch(() => undefined);
      if (result?.recommended !== undefined) identity = result.identities[result.recommended];
    }
    if (identity) source.mediaIdentity = identity;
    const previous = this.queue.jobs.find(job => {
      const prior = this.state.descriptions[job.id];
      return prior?.versionRequested && samePath(prior.versionRequested, source.versionRequested!) && job.fileId === source.file.id &&
        (source.versionAccount ? source.versionAccount === prior.versionAccount : !prior.versionAccount) &&
        (job.status === "skipped" || (job.status !== "canceled" && (job.libraryVersion?.state === "needs-review" || !!prior.versionCandidate)));
    });
    if (previous && source.versionRetainCloud) {
      const d = this.state.descriptions[previous.id], key = d.versionCleanupKey;
      const pending = key ? this.state.versionCleanups?.[key] : undefined;
      d.versionRetainCloud = true;
      if (pending) await this.versionCleanup.keep(pending);
      await this.persist();
    }
    // Existing decisions never suppress a new request after its retained file disappears.
    if (previous?.status === "skipped") {
      const earlier = this.state.descriptions[previous.id];
      const stable = source.file.sha1 ? earlier.file.sha1 === source.file.sha1 && earlier.file.size === source.file.size :
        !!source.file.updatedAt && !!source.file.crc32 && source.file.updatedAt === earlier.file.updatedAt &&
          source.file.crc32 === earlier.file.crc32 && source.file.size === earlier.file.size;
      if (stable && earlier.versionRetained && await verifyLibraryFile(earlier.versionRetained, signal).catch(() => false)) {
        const receiptKind: CleanupDisposition = previous.libraryVersion?.state === "already-downloaded" ? "duplicate" : "inferior";
        this.linkVersionCleanup(earlier, earlier.versionRetained, receiptKind, source);
        if (receipt) this.state.receipts[receipt.requestId] = { fingerprint: receipt.fingerprint, jobId: previous.id };
        await this.persist(); this.emit();
        return previous.id;
      }
      previous.status = "canceled";
      previous.libraryVersion = { state: "needs-review", reason: "The previous skip decision no longer describes the library or cloud file." };
      await this.persist();
    } else if (previous) return previous.id;
    const plan = identity ? planMedia(source.root, source.file.name, identity) : undefined;
    const history = this.versionHistory(source, identity);
    const found = await findLibraryCopy({ root: source.root, incoming: source.file, mediaIdentity: identity,
      canonicalPath: plan?.destination, candidates: history, signal,
      onProgress: ({ phase, ...counts }) => this.showLibraryCheck(phase, counts),
    }).catch(() => ({ review: true, unavailable: true } as const));
    this.ensureOpen();
    if ((this.state.paused || this.versionPauseRequested) && !explicit) return "";
    if (tokenAtStart !== this.store.token) throw new Error("The connected account changed.");
    if (!found) return;
    if ("review" in found) {
      if (found.unavailable) this.showLibraryCheck("unavailable");
      return this.saveSkippedVersion(source, jobId, { state: "needs-review",
        reason: found.unavailable ? "The library check could not finish. Check access to the library folders."
          : "An existing library copy could not be identified safely.",
        canDownload: true,
      }, receipt);
    }
    const copy = found.copy;
    const retainedName = path.basename(copy.path);
    if (found.exact) return this.saveSkippedVersion(source, jobId, { state: "already-downloaded", retainedName,
      reason: "The library already has this verified copy." }, receipt, copy, "duplicate");
    if (!this.libraryIdentityMatches(identity, copy.identity)) return this.saveSkippedVersion(source, jobId,
      { state: "needs-review", reason: "The edition or episode could not be confirmed.", retainedName, canDownload: true }, receipt);
    this.showLibraryCheck("comparing");
    let workspace: string;
    try { workspace = await this.versionWorkspace(source.root, true); }
    catch { return this.saveSkippedVersion(source, jobId, { state: "needs-review", retainedName,
      reason: "Protected comparison storage is unavailable.", canDownload: true }, receipt); }
    const local = await probeLibraryVideo(copy.path, signal, this.options.ffprobePath);
    if (!local || !await verifyLibraryFile(copy, signal).catch(() => false)) return this.saveSkippedVersion(source, jobId,
      { state: "needs-review", reason: "The library video could not be compared. Check FFprobe and the retained file.", retainedName, canDownload: true }, receipt);
    let claimed;
    if (source.file.sizeKnown && source.file.size > 0) try {
      const url = await this.api.downloadUrl(source.file.id, signal);
      claimed = await probeOriginalVideoPrefix(url, { transport: this.options.transport ?? fetch,
        filesize: source.file.size, temporaryRoot: workspace, signal, executable: this.options.ffprobePath });
    } catch { /* Some original formats cannot be probed without staging. */ }
    this.ensureOpen();
    if ((this.state.paused || this.versionPauseRequested) && !explicit) return "";
    if (tokenAtStart !== this.store.token) throw new Error("The connected account changed.");
    const quality = compareLibraryVersions(local, claimed, { sameEdition: true, suspectedUpscale: /\bupscal(?:e|ed|ing)\b/i.test(source.file.name) });
    if (quality.outcome === "existing") return this.saveSkippedVersion(source, jobId,
      { state: "kept-existing", reason: this.versionReason(quality.reason), retainedName }, receipt, copy, "inferior");
    if ((claimed && quality.reason !== "quality-uncertain" && quality.reason !== "tracks-differ" && quality.outcome === "review") ||
        (!claimed && quality.facts.existingTier && Number(/\b(720|1080|2160)p\b/i.exec(source.file.name)?.[1]) < quality.facts.existingTier)) {
      return this.saveSkippedVersion(source, jobId, { state: "needs-review", reason: claimed ? this.versionReason(quality.reason) :
        "The advertised version is lower resolution and could not be verified.", retainedName, canDownload: true }, receipt);
    }
    const limit = this.store.settings.stagingMaxBytes;
    const reserved = Object.values(this.state.descriptions).reduce((sum, entry) => entry.versionCandidate && !entry.versionCandidate.discarded ? sum + entry.file.size : sum, 0);
    const available = await fs.statfs(workspace, { bigint: true }).then(result => result.bavail * result.bsize, () => 0n);
    if (!source.file.sizeKnown || source.file.size < 1 || reserved + source.file.size > limit ||
        available < BigInt(source.file.size + this.store.settings.stagingMinimumFreeBytes)) {
      return this.saveSkippedVersion(source, jobId, { state: "needs-review", retainedName, reason: "Protected comparison storage has insufficient verified capacity.", canDownload: true }, receipt);
    }
    source.versionCandidate = { original: copy, dir: source.dir, staged: this.store.settings.stageDownloads };
    source.root = workspace;
    source.dir = path.join(workspace, jobId);
  }
  private showLibraryCheck(phase: LibraryCheck["phase"], counts: Omit<LibraryCheck, "phase"> = this.libraryCheck ??
    { directories: 0, files: 0, candidates: 0 }): void {
    const previous = this.libraryCheck?.phase;
    const { directories, files, candidates } = counts;
    this.libraryCheck = { phase, directories, files, candidates };
    const now = performance.now();
    if (previous !== phase || now - this.libraryCheckEmittedAt >= 250) {
      this.libraryCheckEmittedAt = now;
      this.emit();
    }
  }
  private scheduleLibraryVersions(): void {
    if (this.closed || this.state.paused || this.versionPauseRequested || this.accepting || this.cleanupFlight || this.versionFlight || this.versionTasks.size) return;
    const job = this.queue.jobs.find(item => {
      const source = this.state.descriptions[item.id];
      if (!source?.versionCandidate || !["completed", "unverified"].includes(item.status)) return false;
      if (this.mediaPathsOverlap([item.destination, source.versionCandidate.original.path])) return false;
      const phase = source.versionReplacement?.phase;
      const interrupted = !!phase && !["installed", "restored"].includes(phase);
      return item.libraryVersion?.state === "checking" || (interrupted && !this.versionRecovered.has(item.id));
    });
    if (!job) return;
    const controller = new AbortController();
    this.versionTasks.set(job.id, controller);
    this.versionRecovered.add(job.id);
    const task = this.finishLibraryVersion(job, AbortSignal.any([this.shutdownSignal.signal, controller.signal])).finally(() => {
      this.versionTasks.delete(job.id);
      if (this.versionFlight === task) this.versionFlight = undefined;
      if (!controller.signal.aborted) this.scheduleLibraryVersions();
    });
    this.versionFlight = task;
    void this.track(task).catch(() => {});
  }
  private async candidateLibraryCopy(job: DownloadJob, source: Description, signal: AbortSignal): Promise<LibraryCopy> {
    const record = this.state.recovery?.[job.id];
    if (!record || job.status !== "completed" || job.verification !== "verified" || record.intent !== "run") throw new Error("The candidate was not verified.");
    const root = await this.versionCandidateRoot(source, job.id);
    const proof = await captureLibraryFile(root, job.destination, signal);
    const published = record.finalization;
    if (!published || published.phase !== "published" || published.verification !== "verified" ||
        proof.dev !== published.dev || proof.ino !== published.ino || proof.length !== published.length || proof.sha256 !== published.sha256)
      throw new Error("The verified candidate changed.");
    return { path: job.destination, root, proof, managedJobId: job.id, identity: source.mediaIdentity };
  }
  private async finishLibraryVersion(job: DownloadJob, signal: AbortSignal): Promise<void> {
    const source = this.state.descriptions[job.id], retained = source.versionCandidate!.original;
    const retainedName = path.basename(retained.path);
    try {
      await this.queue.waitUntilInactive(job.id);
      const phase = source.versionReplacement?.phase;
      if (phase && ["restore-pending", "installed-held", "restore-publish-pending", "restored"].includes(phase)) {
        await this.finishLibraryRestore(job, source, signal);
        return;
      }
      const candidate = await this.candidateLibraryCopy(job, source, signal);
      if (source.versionReplacement) {
        await this.applyVersionUpgrade(job, source, candidate, signal);
        return;
      }
      if (!await verifyLibraryFile(retained, signal)) throw new Error("The retained file changed.");
      const refreshed = await this.api.getFile(source.file.id, signal);
      if (refreshed.id !== source.file.id || refreshed.isFolder || refreshed.name !== source.file.name ||
          refreshed.size !== source.file.size || (source.file.sha1 && refreshed.sha1 !== source.file.sha1) ||
          (source.file.crc32 && refreshed.crc32 !== source.file.crc32) || (source.file.updatedAt && refreshed.updatedAt !== source.file.updatedAt))
        throw new Error("The cloud source changed during comparison.");
      const [current, incoming] = await Promise.all([probeLibraryVideo(retained.path, signal, this.options.ffprobePath),
        probeLibraryVideo(candidate.path, signal, this.options.ffprobePath)]);
      const context = { sameEdition: this.libraryIdentityMatches(retained.identity, candidate.identity),
        suspectedUpscale: /\bupscal(?:e|ed|ing)\b/i.test(source.file.name) };
      let result = compareLibraryVersions(current, incoming, context);
      if (result.outcome === "review" && current && incoming) {
        const hypothetical = compareLibraryVersions(current, incoming, { ...context, identicalVideo: true });
        if (["better-audio", "worse-audio", "equivalent"].includes(hypothetical.reason)) {
          const [oldHash, newHash] = await Promise.all([fingerprintLibraryVideo(retained.path, signal, this.options.ffmpegPath),
            fingerprintLibraryVideo(candidate.path, signal, this.options.ffmpegPath)]);
          result = compareLibraryVersions(current, incoming, { ...context, identicalVideo: !!oldHash && oldHash === newHash });
        }
      }
      signal.throwIfAborted();
      if (this.state.paused || !await verifyLibraryFile(retained, signal) || !await verifyLibraryFile(candidate, signal)) throw new Error("A file changed during version comparison.");
      if (result.outcome === "existing") {
        job.status = "skipped";
        job.libraryVersion = { state: "kept-existing", reason: this.versionReason(result.reason), retainedName };
        source.versionRetained = retained;
        this.linkVersionCleanup(source, retained, result.reason === "equivalent" ? "tie" : "inferior");
        await this.persist();
        await this.discardComparisonCopy(source, candidate, signal);
      } else if (result.outcome === "upgrade") {
        if (retained.managedJobId) {
          await this.applyVersionUpgrade(job, source, candidate, signal);
          return;
        }
        if (!await checkLibraryPlayback(candidate.path, signal, this.options.ffmpegPath) || !await verifyLibraryFile(candidate, signal)) {
          job.libraryVersion = { state: "needs-review", retainedName, reason: "The candidate could not be confirmed playable." };
          await this.persist(); this.emit(); return;
        }
        job.libraryVersion = { state: "needs-review", reason: "A verified upgrade is ready. Approve replacement of the older library file.", retainedName, canReplace: true };
      } else job.libraryVersion = { state: "needs-review", reason: this.versionReason(result.reason), retainedName };
      await this.persist();
      this.emit();
    } catch {
      if (signal.aborted || this.closed) return;
      job.libraryVersion = { state: "needs-review", retainedName,
        reason: source.versionReplacement ? "The replacement needs review. The recovery copies were retained." : "A verified comparison could not be completed.",
        ...(source.versionReplacement ? { canReplace: !["restore-pending", "installed-held", "restore-publish-pending"].includes(source.versionReplacement.phase),
          canRestore: ["restore-pending", "installed-held", "restore-publish-pending"].includes(source.versionReplacement.phase) } : {}) };
      await this.persist().catch(() => {});
      this.emit();
    }
  }
  private async discardComparisonCopy(source: Description, candidate: LibraryCopy, signal: AbortSignal): Promise<void> {
    if (!source.versionCandidate || source.versionCandidate.discarded || signal.aborted ||
        !samePath(path.dirname(candidate.path), source.dir) || !await verifyLibraryFile(candidate, signal).catch(() => false)) return;
    // This is the verified temporary candidate in the engine's private workspace.
    await fs.unlink(candidate.path).then(() => { source.versionCandidate!.discarded = true; }, () => {});
  }
  private async applyVersionUpgrade(job: DownloadJob, source: Description, candidate: LibraryCopy, signal: AbortSignal): Promise<void> {
    const original = source.versionCandidate!.original;
    if (this.state.paused) throw new Error("Engine is paused.");
    const workspace = await this.versionWorkspace(original.root, false);
    if (!source.versionReplacement) {
      if (!await checkLibraryPlayback(candidate.path, signal, this.options.ffmpegPath) || !await verifyLibraryFile(candidate, signal))
        throw new Error("The candidate could not be confirmed playable.");
      source.versionReplacement = planLibraryReplacement({ original, candidate, backupRoot: workspace, backupKey: pathIdentity(original.path) });
      await this.persist();
    }
    const transaction = source.versionReplacement;
    if (!samePath(transaction.original.path, original.path) || !samePath(transaction.original.root, original.root) ||
        !samePath(transaction.candidate.path, candidate.path) || !samePath(transaction.backupRoot, workspace))
      throw new Error("The saved replacement is outside authorized storage.");
    await replaceLibraryCopy(transaction, async updated => {
      source.versionReplacement = updated;
      await this.persist();
    }, signal);
    source.versionReplacement = transaction;
    job.libraryVersion = { state: "upgraded", retainedName: path.basename(original.path),
      reason: "The verified upgrade is in the library. The previous version is available for restore.", canRestore: true };
    await this.persist();
    this.emit();
    await this.updateUpgradeCompanions(job, source, transaction, signal);
    await this.discardComparisonCopy(source, candidate, signal);
    await this.persist();
  }
  private async updateUpgradeCompanions(job: DownloadJob, source: Description, transaction: LibraryReplacementIntent, signal: AbortSignal): Promise<void> {
    const installed = transaction.installed, identity = source.mediaIdentity;
    if (!source.media?.enabled || !installed || !identity) return;
    const beforePublish = async () => {
      signal.throwIfAborted();
      if (this.state.paused || !await verifyLibraryFile(installed, signal)) throw new Error("The installed video changed.");
    };
    const plan = planMedia(installed.root, installed.path, identity);
    try { if (samePath(plan.destination, installed.path)) await writeMediaNfo(installed.root, plan.nfo, beforePublish); }
    catch { /* Preserve user-owned or shared NFO files. */ }
    const apiKey = this.mediaProviders().openSubtitlesKey;
    const subtitles = apiKey && source.media.languages.length ? await collectSubtitles({ videoPath: installed.path, root: installed.root,
      originalName: source.file.name, identity, languages: source.media.languages, apiKey, fetcher: this.options.transport ?? fetch,
      signal, beforePublish }).catch(() => undefined) : undefined;
    if (!signal.aborted && !this.closed) {
      job.media = { status: "ready", identity, ...(subtitles ? { subtitles } : {}) };
      await this.persist(); this.emit();
    }
  }
  private async finishLibraryRestore(job: DownloadJob, source: Description, signal: AbortSignal): Promise<void> {
    const transaction = source.versionReplacement;
    const original = source.versionCandidate?.original;
    if (!transaction || !original || !samePath(original.path, transaction.original.path) ||
        !samePath(transaction.backupRoot, await this.versionCandidateRoot(source, job.id))) throw new Error("The saved replacement is outside authorized storage.");
    await restoreLibraryCopy(transaction, async updated => { source.versionReplacement = updated; await this.persist(); }, signal);
    source.versionReplacement = transaction;
    job.libraryVersion = { state: "restored", retainedName: path.basename(transaction.original.path), reason: "The previous playable version is back in the library." };
    delete job.media;
    await this.persist(); this.emit();
  }
  private async reviewLibraryVersion(value: unknown, action: unknown): Promise<void> {
    if (typeof value !== "string") throw new Error("Invalid job.");
    const job = this.queue.jobs.find(item => item.id === value), source = this.state.descriptions[value];
    if (!job?.libraryVersion || !source) throw new Error("Review the library version before downloading again.");
    if (action === "keep-cloud") {
      const pending = source.versionCleanupKey && this.state.versionCleanups?.[source.versionCleanupKey];
      if (!pending) throw new Error("No put.io removal is scheduled.");
      source.versionRetainCloud = true;
      const result = await this.versionCleanup.keep(pending);
      if (result.state !== "canceled") throw new Error("Put.io removal is already in progress or completed.");
      return;
    }
    if (this.state.paused) throw new Error("Engine is paused.");
    if (action === "download" && job.libraryVersion.canDownload && !source.versionCandidate) {
      const refreshed = await this.api.getFile(source.file.id, this.shutdownSignal.signal);
      if (refreshed.id !== source.file.id || refreshed.isFolder) throw new Error("The cloud file changed.");
      source.versionRetainCloud = true;
      const next: Description = { ...source, file: refreshed, cleanup: false, versionProtection: false,
        versionRetainCloud: true, media: undefined, mediaDestination: undefined, versionCleanupKey: undefined, staging: undefined };
      const key = source.versionCleanupKey;
      if (key && this.state.versionCleanups?.[key]) await this.versionCleanup.keep(this.state.versionCleanups[key]);
      const previous = job.status;
      job.status = "canceled";
      try { await this.enqueue(next, undefined, true); }
      catch (error) { job.status = previous; throw error; }
      job.libraryVersion = { state: "overridden", reason: "A separate download was requested." };
      await this.persist(); this.emit(); return;
    }
    if (action === "restore" && job.libraryVersion.canRestore && this.versionTasks.has(job.id)) await this.versionFlight?.catch(() => {});
    if ((action === "replace" && job.libraryVersion.canReplace) || (action === "restore" && job.libraryVersion.canRestore))
      await this.cleanupFlight?.catch(() => {});
    if (!source.versionCandidate || this.state.paused || this.cleanupFlight || this.versionFlight || this.versionTasks.size) throw new Error("A library version check is in progress.");
    const controller = new AbortController();
    const signal = AbortSignal.any([this.shutdownSignal.signal, controller.signal]);
    this.versionTasks.set(job.id, controller);
    try {
      if (action === "replace" && job.libraryVersion.canReplace) {
        await this.applyVersionUpgrade(job, source, await this.candidateLibraryCopy(job, source, signal), signal);
      } else if (action === "restore" && job.libraryVersion.canRestore && source.versionReplacement) {
        await this.finishLibraryRestore(job, source, signal);
      } else throw new Error("This library version action is unavailable.");
    } finally { this.versionTasks.delete(job.id); this.scheduleLibraryVersions(); }
  }

  private enqueue(d: Description, receipt?: { requestId: string; fingerprint: string }, explicit = false): Promise<string> {
    const operation = this.enqueueWrites.catch(() => {}).then(async () => {
      this.ensureOpen();
      if (this.mediaPathsOverlap([path.join(d.dir,safeName(d.file.name)), ...(d.mediaDestination ? [d.mediaDestination] : [])])) throw new Error("An overlapping media operation is active; try again after it finishes.");
      const originalRoot = d.root;
      const relative = path.relative(originalRoot, d.dir);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Download directory is outside its selected root.");
      const protectedVideo = !!d.versionProtection && !d.zip && isMediaVideo(d.file.name);
      if (protectedVideo) this.showLibraryCheck("scanning", { directories: 0, files: 0, candidates: 0 });
      try { d.root = await this.validateDirectory(originalRoot); }
      catch (error) {
        if (protectedVideo) {
          this.showLibraryCheck("unavailable");
          throw new Error("The selected library folder is unavailable.");
        }
        throw error;
      }
      d.dir = path.join(d.root, relative);
      const proposed = randomUUID();
      let version: string | undefined;
      try { version = await this.inspectLibraryVersion(d, proposed, receipt, explicit); }
      catch (error) {
        if (protectedVideo) this.showLibraryCheck("stopped");
        throw error;
      }
      if (protectedVideo && this.libraryCheck?.phase !== "unavailable") {
        const state = this.queue.jobs.find(job => job.id === version)?.libraryVersion?.state;
        const outcome = state === "already-downloaded" || state === "kept-existing" ? state
          : version === "" ? "stopped"
          : version !== undefined ? "needs-review"
          : d.versionCandidate ? "staging" : "no-match";
        this.showLibraryCheck(outcome);
      }
      if (version !== undefined) return version;
      if (this.store.settings.stageDownloads) {
        const stage = this.roots.length ? this.stagingRoot : await this.validateDirectory(this.store.settings.stagingDirectory);
        if (!stage || !samePath(await fs.realpath(stage), stage)) throw new Error("Staging directory is not authorized.");
        const within = (base: string, value: string) => { const rel = path.relative(base, value); return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
        if (within(stage, d.dir) || within(d.dir, stage)) throw new Error("Staging directory must be separate from the download directory.");
        const stageStat = await fs.lstat(stage, { bigint: true });
        d.staging = { root: stage, rootDev: String(stageStat.dev), rootIno: String(stageStat.ino), namespace: `.putio-${this.state.id}`, maxBytes: this.store.settings.stagingMaxBytes, minimumFreeBytes: this.store.settings.stagingMinimumFreeBytes };
      }
      if (d.media?.enabled && !d.versionCandidate && !d.zip && isMediaVideo(d.file.name)) {
        const existing = this.queue.findRequestedJob(d.file.id, path.join(d.dir, safeName(d.file.name)), "file", explicit);
        if (!explicit && existing) return existing.id;
        const token = this.mediaProviders().tmdbToken;
        if (token) try {
          const matches = await searchMedia(d.file.name, token, this.options.transport ?? fetch, AbortSignal.any([this.shutdownSignal.signal, AbortSignal.timeout(10000)]));
          if (matches.recommended !== undefined && matches.identities[matches.recommended]) {
            const identity = matches.identities[matches.recommended];
            const plan = planMedia(d.root, d.file.name, identity);
            await ensureSafeDirectory(d.root, path.dirname(plan.destination));
            const occupied = await fs.lstat(plan.destination).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw error; });
            if (!occupied) { d.mediaIdentity = identity; d.mediaDestination = plan.destination; }
          }
        } catch { /* Optional identification never blocks original delivery. */ }
      }
      this.ensureOpen();
      this.queue.paused = true;
      this.accepting = true;
      this.state.descriptions[proposed] = d;
      try {
        const jobId = await this.queue.enqueue(d.file, d.dir, this.source(d), this.cleanup(d, proposed), d.root, proposed, { deleteAfterDownload: d.cleanup, deleteSourceFolders: d.deleteSourceFolders ?? false, speedLimitBytesPerSecond: d.speedLimitBytesPerSecond ?? 0, staging: d.staging, destination: d.mediaDestination }, d.root, explicit, d.zip ? "zip" : "file", () => explicit || !this.state.paused, this.sourceIdentity(d));
        if (this.closed) { if (jobId === proposed) this.queue.cancel([jobId]); delete this.state.descriptions[proposed]; throw new Error("Engine is closed."); }
        if (jobId !== proposed) delete this.state.descriptions[proposed];
        else if (d.versionCandidate) {
          const job = this.queue.jobs.find(item => item.id === jobId)!;
          job.libraryVersion = { state: "checking", reason: "A possible upgrade is being checked in protected storage.", retainedName: path.basename(d.versionCandidate.original.path) };
        } else if (d.media?.enabled && isMediaVideo(d.file.name)) {
          const job = this.queue.jobs.find(item => item.id === jobId)!;
          job.media = d.mediaIdentity ? { status: "pending", identity: d.mediaIdentity } : { status: "needs-review", message: "Media identification needs review." };
        }
        if (receipt) this.state.receipts[receipt.requestId] = { fingerprint: receipt.fingerprint, jobId };
        try { await this.persist(); } catch (error) {
          if (jobId === proposed) this.queue.cancel([jobId]);
          if (receipt) delete this.state.receipts[receipt.requestId];
          throw error;
        }
        return jobId;
      } finally { this.accepting = false; this.queue.paused = this.closed || this.state.paused; if (!this.closed) { this.queue.pump(); this.emit(); } }
    });
    this.enqueueWrites = operation; return operation;
  }
  private persist(): Promise<void> {
    this.state.jobs = structuredClone(this.queue.jobs);
    const json = JSON.stringify(this.state);
    this.writes = this.writes.catch(() => {}).then(async () => {
      await fs.mkdir(this.options.stateDirectory, { recursive: true });
      const file = path.join(this.options.stateDirectory, "engine.json");
      await fs.writeFile(file + ".tmp", json, { mode: 0o600, flush: true });
      let firstSharingError: unknown;
      for (let attempt = 0; ; attempt++) {
        try { await fs.rename(file + ".tmp", file); break; }
        catch (error) {
          if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
          firstSharingError ??= error;
          if (attempt >= 4) throw firstSharingError;
          await new Promise(resolve => setTimeout(resolve, 20 * 2 ** attempt));
        }
      }
    });
    return this.writes;
  }
  private queueChanged() {
    if (this.closed || this.accepting) return;
    this.scheduleFolderCleanup();
    this.scheduleAutomaticMedia();
    this.scheduleLibraryVersions();
    const states = this.queue.jobs.map(j => `${j.id}:${j.status}`).join("|");
    if (states !== this.jobStates) {
      this.jobStates = states;
      const persisted = this.persist().catch(() => { this.connection = { status: "error", message: "Could not save engine state." }; this.emit(); throw new Error("Could not save engine state."); });
      this.emit();
      return persisted;
    } else if (!this.progressTimer) this.progressTimer = setTimeout(() => {
      this.progressTimer = undefined;
      void this.persist().catch(() => { this.connection = { status: "error", message: "Could not save engine state." }; this.emit(); });
      this.emit();
    }, 1000);
  }
  private ruleStillMatches(details: FolderCleanup): boolean {
    if (!details.ruleId) return true;
    const rule = this.store.rules.find(item => item.id === details.ruleId);
    return !!rule && rule.folderId === details.ruleRoot && rule.minSizeBytes === details.minSizeBytes && JSON.stringify(rule.extensions) === JSON.stringify(details.extensions);
  }
  private folderOutcome(jobId: string, phase: "not-started" | "in-flight" | "succeeded" | "failed" | "unknown") {
    const job = this.queue.jobs.find(item => item.id === jobId), record = this.state.recovery?.[jobId];
    if (!job || !record?.cleanup || record.cleanup.phase === "unknown" || record.cleanup.phase === "failed") return;
    record.cleanup = { phase, step: "folder" };
    if (phase !== "in-flight") {
      job.cleanupStatus = phase;
      job.cleanupWarning = phase === "succeeded" ? undefined : phase === "failed" ? "Source folder cleanup failed." : phase === "unknown" ? "Source folder cleanup outcome is unknown." : "Source folder cleanup was not completed.";
    }
  }
  private async verifyStagedFolderDestination(job: DownloadJob, record: DownloadRecovery, root: string): Promise<void> {
    const delivery = record.delivery, evidence = record.finalization;
    if (!delivery || !evidence || !record.owned || record.owned.dev !== evidence.dev || record.owned.ino !== evidence.ino || delivery.destinationAnchorRelease) throw new Error("Staged destination ownership requires attention.");
    const directory = path.dirname(job.destination), { verifyArtifactAnchor, closeArtifact } = await import("../core/staged-delivery.js");
    await ensureSafeDirectory(root, directory, false);
    await verifyArtifactAnchor({ root: directory, name: record.partial, owned: record.owned });
    const handle = await fs.open(job.destination, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const hash = createHash("sha256"), buffer = Buffer.alloc(64 * 1024); let length = 0;
      while (true) { const read = await handle.read(buffer, 0, buffer.length, length); if (!read.bytesRead) break; hash.update(buffer.subarray(0, read.bytesRead)); length += read.bytesRead; }
      const opened = await handle.stat({ bigint: true }), current = await fs.lstat(job.destination, { bigint: true });
      await ensureSafeDirectory(root, directory, false); await verifyArtifactAnchor({ root: directory, name: record.partial, owned: record.owned });
      if (!opened.isFile() || !current.isFile() || current.isSymbolicLink() || String(opened.dev) !== evidence.dev || String(opened.ino) !== evidence.ino || String(current.dev) !== evidence.dev || String(current.ino) !== evidence.ino || length !== evidence.length || Number(opened.size) !== length || Number(current.size) !== length || hash.digest("hex") !== evidence.sha256) throw new Error("Staged destination could not be verified.");
    } finally { await closeArtifact(handle, "destination", (_role, uncertain, settlement) => this.queue.retainUncertain(job.id, uncertain, settlement), this.options.stagedCloseAdapter); }
  }
  private async releaseSettledFolderAnchors(): Promise<void> {
    for (const job of this.queue.jobs) {
      let record = this.state.recovery?.[job.id];
      if (!record?.delivery || record.cleanup?.step !== "folder" || record.cleanup.phase === "in-flight" || job.status !== "completed" || job.stagingWarning || [...this.folderCandidates.values()].some(candidate => candidate.jobId === job.id)) continue;
      await this.queue.waitUntilInactive(job.id);
      record = this.state.recovery?.[job.id];
      if (this.closed || this.queue.hasUncertainOpen() || !record?.delivery || record.closeUncertainProcess !== undefined || record.cleanup?.step !== "folder" || record.cleanup.phase === "in-flight" || job.status !== "completed" || job.stagingWarning || [...this.folderCandidates.values()].some(candidate => candidate.jobId === job.id)) continue;
      if (record.delivery.stageAnchorRelease === "released" && (!record.owned || record.delivery.destinationAnchorRelease === "released") && !record.delivery.retiredDestinations?.some(item => item.release !== "released")) continue;
      try { await this.persist(); await releaseStagedAnchors(job, record, () => this.persist(), (_role, handle, settlement) => this.queue.retainUncertain(job.id, handle, settlement), this.options.stagedCloseAdapter); }
      catch (error) { await this.queue.retainCloseError(job.id, error); job.stagingWarning = "The verified output is safe, but its staging anchor needs inspection."; await this.persist().catch(() => {}); }
    }
  }
  private scheduleFolderCleanup() {
    if (this.closed || !this.folderCandidates.size) return;
    if (this.folderDrain) { this.folderDrainRequested = true; return; }
    const work = (async () => {
      try { await this.scanner.whenIdle(); }
      catch { for (const candidate of this.folderCandidates.values()) this.folderOutcome(candidate.jobId, "failed"); this.folderCandidates.clear(); await this.persist(); this.emit(); return; }
      for (const [key, candidate] of this.folderCandidates) {
        if (this.closed) return;
        const job = this.queue.jobs.find(item => item.id === candidate.jobId);
        if (!job || job.status !== "completed" || job.error || job.cleanupStatus !== "not-started") continue;
        const details = candidate.description.folderCleanup!;
        if (!this.ruleStillMatches(details) || (details.ruleId && this.scanStatus !== "idle")) { this.folderCandidates.delete(key); this.folderOutcome(job.id, "not-started"); await this.persist(); this.emit(); continue; }
        let dispatched = false;
        let affected = [job.id];
        try {
          const generation = this.rulesGeneration;
          const protectedRoots = new Set(this.store.rules.map(rule => rule.folderId));
          if (candidate.folderId === "0" || protectedRoots.has(candidate.folderId)) { this.folderCandidates.delete(key); this.folderOutcome(job.id, "not-started"); await this.persist(); this.emit(); continue; }
          const folder = await this.api.getFile(candidate.folderId, this.shutdownSignal.signal);
          if (!folder.isFolder || folder.id !== candidate.folderId) throw new Error("Invalid source folder.");
          const ancestors = details.ancestry;
          const position = ancestors.indexOf(candidate.folderId);
          const expectedParent = position > 0 ? ancestors[position - 1] : details.ruleRoot;
          if (expectedParent && folder.parentId !== expectedParent) throw new Error("Source folder moved.");
          const folders = new Set<string>(), files = new Set<string>();
          const extensions = details.extensions.map(ext => ext.toLowerCase().replace(/^\./, ""));
          let eligible = false, protectedFolder = false;
          const visit = async (folderId: string): Promise<void> => {
            if (folders.has(folderId)) throw new Error("Folder cycle encountered.");
            folders.add(folderId);
            if (protectedRoots.has(folderId)) protectedFolder = true;
            for (const file of await this.api.listFiles(folderId, this.shutdownSignal.signal)) {
              if (file.parentId !== folderId || !/^\d{1,20}$/.test(file.id)) throw new Error("Ambiguous folder contents.");
              if (file.isFolder) await visit(file.id);
              else {
                files.add(file.id);
                if (file.size >= details.minSizeBytes && (!extensions.length || extensions.includes(path.extname(file.name).slice(1).toLowerCase()))) eligible = true;
              }
            }
          };
          await visit(candidate.folderId);
          const blocked = this.queue.jobs.some(other => {
            const d = this.state.descriptions[other.id];
            const related = files.has(other.fileId) || !!d && (folders.has(d.file.parentId) || (d.folderCleanup?.ancestry ?? []).some(folderId => folders.has(folderId)));
            if (!related) return false;
            // Explicit folder Keep protects that source subtree even after its file was removed.
            if (d?.folderCleanupKeep) return true;
            // A completed Keep-file job protects its still-present source, even if this rule excludes it.
            if (d && !d.cleanup && files.has(other.fileId)) return true;
            return other.status !== "completed" || !!other.error;
          });
          if (blocked) continue;
          if (eligible || protectedFolder || this.closed || this.state.paused || this.state.recovery?.[candidate.jobId]?.intent !== "run" || this.scanStatus === "scanning" || this.rulesGeneration !== generation || !this.ruleStillMatches(details) || this.store.rules.some(rule => folders.has(rule.folderId))) { this.folderCandidates.delete(key); this.folderOutcome(job.id, "not-started"); await this.persist(); this.emit(); continue; }
          affected = [...new Set([...this.folderCandidates.values()].filter(other => folders.has(other.folderId)).map(other => other.jobId))];
          for (const id of affected) this.folderOutcome(id, "in-flight");
          await this.persist();
          if (this.closed || this.state.paused || affected.some(id => this.state.recovery?.[id]?.intent !== "run") || this.scanStatus === "scanning" || this.rulesGeneration !== generation || !this.ruleStillMatches(details) || this.store.rules.some(rule => folders.has(rule.folderId))) {
            for (const id of affected) this.folderOutcome(id, "not-started");
            this.folderCandidates.delete(key); await this.persist(); this.emit(); continue;
          }
          for (const id of affected) {
            const completed = this.queue.jobs.find(item => item.id === id), record = this.state.recovery?.[id], description = this.state.descriptions[id];
            if (record?.delivery) { if (!completed || !description) throw new Error("Staged destination is unavailable."); await this.verifyStagedFolderDestination(completed, record, description.root); }
          }
          if (this.closed || this.state.paused || affected.some(id => this.state.recovery?.[id]?.intent !== "run")) {
            for (const id of affected) this.folderOutcome(id, "not-started");
            this.folderCandidates.delete(key); await this.persist(); this.emit(); continue;
          }
          // The provider exposes no conditional delete; a remote addition after this scan can race this request.
          dispatched = true;
          await this.api.deleteFile(candidate.folderId);
          for (const [otherKey, other] of this.folderCandidates) if (folders.has(other.folderId)) this.folderCandidates.delete(otherKey);
          for (const id of affected) this.folderOutcome(id, [...this.folderCandidates.values()].some(other => other.jobId === id) ? "not-started" : "succeeded");
          try { await this.persist(); } catch (error) { for (const id of affected) this.folderOutcome(id, "unknown"); throw error; }
          this.emit();
        } catch (error) {
          this.folderCandidates.delete(key);
          const definite = !dispatched || error instanceof PutioRequestError && [400, 401, 403].includes(error.status ?? 0);
          if (!this.closed) { for (const id of affected) this.folderOutcome(id, definite ? "failed" : "unknown"); await this.persist().catch(() => {}); this.emit(); }
        }
      }
    })().finally(() => this.releaseSettledFolderAnchors());
    this.folderDrain = work;
    this.track(work);
    void work.finally(() => { if (this.folderDrain === work) this.folderDrain = undefined; if (!this.closed) this.scheduleAutomaticMedia(); if (this.folderDrainRequested) { this.folderDrainRequested = false; this.scheduleFolderCleanup(); } }).catch(() => {});
  }
  private emit() { this.revision++; const snapshot = this.snapshot(); for (const listener of this.listeners) { try { listener(structuredClone(snapshot)); } catch { /* subscriber is isolated */ } } }
  private listKey(): string | undefined {
    return this.store.token ? createHash("sha256").update(this.state.id).update("\0").update(this.store.token).digest("hex") : undefined;
  }
  private dismissibleDownload(job: DownloadJob): boolean {
    const source = this.state.descriptions[job.id], recovery = this.state.recovery?.[job.id];
    if (job.status === "skipped" && job.libraryVersion) {
      const decision = job.libraryVersion;
      const receipt = source?.versionCleanupKey && this.state.versionCleanups?.[source.versionCleanupKey];
      return ["already-downloaded", "kept-existing"].includes(decision.state) &&
        !decision.canDownload && !decision.canReplace && !decision.canRestore &&
        (!source?.versionCleanupKey || (!!receipt && ["removed", "canceled"].includes(receipt.state)) || (!receipt && source.versionRetainCloud === true)) &&
        (!decision.cleanup || ["removed", "kept"].includes(decision.cleanup.state)) &&
        !source?.versionReplacement && !source?.versionCandidate && !recovery?.mediaMove && !recovery?.closeUncertainProcess &&
        !job.error && !job.stagingWarning && !job.cleanupWarning && !this.versionTasks.has(job.id);
    }
    const delivery = recovery?.delivery;
    const stagingNeedsAttention = !!delivery && ((!!delivery.owned && delivery.stageAnchorRelease !== "released") ||
      (!!recovery?.owned && delivery.destinationAnchorRelease !== "released") ||
      !!delivery.retiredDestinations?.some(item => item.release !== "released"));
    return job.status === "completed" && job.verification === "verified" && !job.libraryVersion && !job.error && !job.stagingWarning && !job.cleanupWarning &&
      !this.mediaFlights.has(job.id) && !this.versionTasks.has(job.id) && !["pending", "needs-review"].includes(job.media?.status ?? "") && !source?.versionReplacement && !source?.versionCleanupKey && !recovery?.mediaMove && !recovery?.closeUncertainProcess && !stagingNeedsAttention &&
      (!recovery?.cleanup || recovery.cleanup.phase === "succeeded") &&
      !["not-started", "failed", "unknown"].includes(job.cleanupStatus ?? "") &&
      ![...this.folderCandidates.values()].some(candidate => candidate.jobId === job.id);
  }
  private dismissed(): { downloads: string[]; transfers: string[] } | undefined {
    const key = this.listKey(); return key ? this.state.dismissedLists?.[key] : undefined;
  }
  private async clearList(kind: "downloads" | "transfers"): Promise<void> {
    const key = this.listKey(); if (!key) throw new Error("Connect your put.io account first.");
    const ids = kind === "downloads" ? this.queue.jobs.filter(job => this.dismissibleDownload(job)).map(job => job.id)
      : (await this.api.listTransfers()).filter(transfer => transfer.status.toUpperCase() === "COMPLETED").map(transfer => transfer.id);
    if (key !== this.listKey()) throw new Error("The connected account changed.");
    const all = this.state.dismissedLists ??= {}; const previous = all[key];
    const next = { downloads: [...(previous?.downloads ?? [])], transfers: [...(previous?.transfers ?? [])] };
    next[kind] = [...new Set([...next[kind], ...ids])]; all[key] = next;
    try { await this.persist(); } catch (error) { if (previous) all[key] = previous; else delete all[key]; throw error; }
    this.emit();
  }
  private snapshot(): EngineSnapshot { const providers = this.mediaProviders(); const dismissedIds = new Set(this.dismissed()?.downloads); return { existingMediaSupported: true, providerVerificationSupported: true, clearListsSupported: true, mediaSupported: true, libraryVersionSupported: true, libraryCheck: this.libraryCheck, mediaProviders: { metadata: !!providers.tmdbToken, subtitles: !!providers.openSubtitlesKey }, fileMovesSupported: true, settings: { ...this.store.settings }, hasToken: !!this.store.token, secureStorageAvailable: this.options.credentials.available(), rules: structuredClone(this.store.rules), jobs: this.queue.jobs.map(job => { const copy = structuredClone(job); delete copy.cleanupPending; const source = this.state.descriptions[job.id]; copy.mediaEligible = !!source && !source.zip && !source.versionCandidate && !copy.libraryVersion && isMediaVideo(source.file.name); if (source?.versionReplacement?.phase === "installed" && source.versionReplacement.installed) copy.destination = source.versionReplacement.installed.path; if (source?.versionReplacement?.phase === "restored") copy.destination = source.versionReplacement.original.path; const cloud = source?.versionCleanupKey && this.state.versionCleanups?.[source.versionCleanupKey]; if (cloud && copy.libraryVersion) copy.libraryVersion.cleanup = this.versionCleanupDisplay(cloud); const record = this.state.recovery?.[job.id]; if (!this.closed && job.status === "completed" && record?.intent === "run" && record.cleanup?.step === "folder" && ["not-started", "in-flight"].includes(record.cleanup.phase) && [...this.folderCandidates.values()].some(candidate => candidate.jobId === job.id)) copy.cleanupPending = true; return copy; }).filter(job => !dismissedIds.has(job.id) || !this.dismissibleDownload(job)), scanStatus: this.scanStatus, stagingNotice: this.state.stagingNotice, engine: { id: this.state.id, label: this.options.label ?? "Local", protocolVersion: 2, epoch: this.epoch, revision: this.revision }, connection: { ...this.connection }, paused: this.state.paused, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, nextRuleRuns: Object.fromEntries(Object.entries(this.nextRuns).map(([key, value]) => [key, new Date(value).toISOString()])), roots: this.roots.map(({ id, label }) => ({ id, label })) }; }
  async getSnapshot() { return this.snapshot(); }
  subscribe(listener: (snapshot: EngineSnapshot) => void, _onError?: (error: Error) => void) { this.listeners.add(listener); listener(this.snapshot()); return () => { this.listeners.delete(listener); }; }
  private now() { return (this.options.now ?? (() => new Date()))().getTime(); }
  private nextRun(rule: AutoDownloadRule, after: number): number {
    const schedule = rule.schedule;
    if (!schedule || schedule.kind === "interval") return after + (schedule?.seconds ?? this.store.settings.autoDownloadInterval) * 1000;
    const [hour, minute] = schedule.time.split(":").map(Number);
    const base = new Date(after);
    for (let offset = 0; offset <= 14; offset++) {
      const day = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset, 12);
      if (schedule.kind === "weekly" && day.getDay() !== schedule.day) continue;
      const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute, 0, 0);
      // Nonexistent wall times are skipped; Date chooses only the first repeated wall time.
      if (candidate.getHours() !== hour || candidate.getMinutes() !== minute) continue;
      if (candidate.getTime() > after) return candidate.getTime();
    }
    throw new Error("Could not calculate rule schedule.");
  }
  private resetTimer() {
    if (this.timer) clearInterval(this.timer);
    const now = this.now();
    this.nextRuns = Object.fromEntries(this.store.rules.map(rule => [rule.id, this.nextRun(rule, now)]));
    this.timer = setInterval(() => { void this.track(this.tickSchedules()).catch(() => {}); }, 1000);
    this.timer.unref();
  }
  async tickSchedules() {
    if (this.closed) return;
    const now = this.now();
    this.scheduleVersionCleanup(now);
    const due = this.store.rules.filter(rule => (this.nextRuns[rule.id] ?? Infinity) <= now);
    if (!due.length) return;
    for (const rule of due) this.nextRuns[rule.id] = this.nextRun(rule, now);
    this.emit();
    if (this.state.paused || !this.store.token) return;
    this.scanStatus = "scanning"; this.emit();
    try { await this.scanner.scan(due); this.scanStatus = "idle"; }
    catch { this.scanStatus = "Scan failed. Check connection and rules."; }
    finally { this.emit(); }
  }
  private async checkRules() { this.ensureOpen(); if (this.state.paused) throw new Error("Engine is paused."); this.scanStatus = "scanning"; this.emit(); try { await this.scanner.scan(this.store.rules); this.scanStatus = "idle"; } catch { this.scanStatus = "Scan failed. Check connection and rules."; throw new Error(this.scanStatus); } finally { this.emit(); } }
  execute(command: EngineCommand, args: unknown[] = [], requestId?: string): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("Engine is closed."));
    if (!Array.isArray(args) || args.length > 3) return Promise.reject(new Error("Invalid command arguments."));
    const retainedFile = command === "downloadFile" && (args[1] as DownloadOptions | undefined)?.deleteAfterDownload === false ? args[0] :
      command === "reviewLibraryVersion" && args[1] === "keep-cloud" && typeof args[0] === "string" ? this.state.descriptions[args[0]]?.file.id : undefined;
    if (typeof retainedFile === "string" && Object.values(this.state.versionCleanups ?? {}).some(item => item.source.id === retainedFile))
      this.versionCloudKeeps.add(retainedFile);
    if (command === "pause") {
      this.versionPauseRequested = true;
      this.versionPauseGeneration++;
      for (const controller of this.mediaControllers.values()) controller.abort();
      for (const controller of this.versionTasks.values()) controller.abort();
    }
    if (command === "cancelDownloads" && (args[0] === undefined || (Array.isArray(args[0]) && args[0].every(value => typeof value === "string")))) {
      const ids = args[0] as string[] | undefined;
      for (const [jobId, controller] of this.mediaControllers) if (!ids || ids.includes(jobId)) controller.abort();
      for (const [jobId, controller] of this.versionTasks) if (!ids || ids.includes(jobId)) controller.abort();
    }
    if (command === "checkRules") return this.track(this.run(command, args, requestId));
    const resumeGeneration = command === "resume" ? this.versionPauseGeneration : undefined;
    const operation = this.commands.catch(() => {}).then(async () => {
      const result = await this.run(command, args, requestId);
      if (resumeGeneration !== undefined && resumeGeneration === this.versionPauseGeneration) {
        this.versionPauseRequested = false;
        this.scheduleLibraryVersions();
        this.scheduleVersionCleanup(this.now());
      }
      return result;
    });
    this.commands = operation; return this.track(operation);
  }
  private async run(command: EngineCommand, args: unknown[], requestId?: string): Promise<unknown> {
    this.ensureOpen();
    const [a, b] = args;
    switch (command) {
      case "storageStatus": {
        if (args.length) throw new Error("Invalid command arguments.");
        const locations: { id: string; kind: "download" | "staging"; path: string }[] = this.roots.length
          ? this.roots.map(root => ({ id: root.id, kind: "download", path: root.path }))
          : this.store.settings.downloadDirectory ? [{ id: "local-download", kind: "download", path: this.store.settings.downloadDirectory }] : [];
        const staging = this.stagingRoot || this.store.settings.stagingDirectory;
        if (staging) locations.push({ id: "staging", kind: "staging", path: staging });
        return storageStatus(locations);
      }
      case "verifyMediaProvider": {
        if (args.length !== 1) throw new Error("Choose a supported provider.");
        if (a === "putio") {
          if (!this.store.token) return { verified: false, message: "Connect put.io on this engine first." };
          try {
            const verified = !!await this.api.accountIdentity(AbortSignal.any([this.shutdownSignal.signal, AbortSignal.timeout(10000)]));
            return { verified, message: verified ? "Connection verified." : "Could not verify the put.io account." };
          } catch { return { verified: false, message: "Could not verify put.io. Check the connection and try again." }; }
        }
        if (a !== "tmdb" && a !== "openSubtitles") throw new Error("Choose a supported provider.");
        return checkMediaProvider(a, this.mediaProviders(), this.options.transport ?? fetch, this.shutdownSignal.signal);
      }
      case "listFiles": return this.api.listFiles(id(a));
      case "moveFile": return this.api.moveFile(id(a), id(b));
      case "renameFile": return this.api.renameFile(id(a), name(b));
      case "createFolder": return this.api.createFolder(id(a), name(b));
      case "deleteFile": return this.api.deleteFile(id(a));
      case "listTransfers": {
        const key = this.listKey(); const transfers = await this.api.listTransfers();
        if (key !== this.listKey()) throw new Error("The connected account changed.");
        const dismissed = this.dismissed()?.transfers ?? [];
        return transfers.filter(transfer => transfer.status.toUpperCase() !== "COMPLETED" || !dismissed.includes(transfer.id));
      }
      case "clearDownloads": case "clearTransfers":
        if (args.length) throw new Error("Invalid command arguments.");
        return this.clearList(command === "clearDownloads" ? "downloads" : "transfers");
      case "cancelTransfer": return this.api.cancelTransfer(id(a));
      case "addTransfer": if (typeof a !== "string" || a.length > 8192 || !/^magnet:\?/i.test(a)) throw new Error("Enter a magnet link."); return this.api.addTransfer(a, id(b));
      case "downloadFile": case "downloadZip": case "retryDownload": {
        if (requestId !== undefined && (typeof requestId !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(requestId))) throw new Error("Invalid request ID.");
        if (requestId && !this.state.receipts[requestId] && Object.keys(this.state.receipts).length >= 10000) throw new Error("Request receipt limit reached.");
        const fingerprint = JSON.stringify([command, a, b]);
        if (requestId && this.state.receipts[requestId]) { const receipt = this.state.receipts[requestId]; if (receipt.fingerprint !== fingerprint) throw new Error("Request ID conflicts with an earlier command."); return { jobId: receipt.jobId }; }
        let d: Description;
        if (command === "retryDownload") {
          if (typeof a !== "string") throw new Error("Invalid job.");
          const old = this.queue.jobs.find(j => j.id === a);
          if (!old || !this.state.descriptions[a]) throw new Error("Job cannot be retried.");
          d = structuredClone(this.state.descriptions[a]);
          if (old.status === "skipped" || (old.libraryVersion?.state === "needs-review" && old.status === "completed") || (old.libraryVersion && !this.state.recovery?.[a]))
            throw new Error("Review the library version before downloading again.");
          const jobId = a;
          const retry = this.enqueueWrites.catch(() => {}).then(async () => {
            this.ensureOpen();
            const root = d.versionCandidate ? await this.versionCandidateRoot(d, jobId) : await this.validateDirectory(d.root);
            if (d.staging && this.state.stagingProbe) throw new Error("A previous staging check requires inspection.");
            await this.validateStagingDescription(d, this.state.recovery?.[jobId]);
            this.queue.paused = true;
            try {
              await this.queue.reconcileSettledCloses();
              const record = this.state.recovery?.[jobId];
              if (record?.closeUncertainProcess !== undefined) throw new Error("Download file could not be safely closed.");
              const released = record?.delivery && (record.delivery.destinationAnchorRelease || record.delivery.retiredDestinations?.some(item => item.release) || (record.delivery.stageAnchorRelease && record.finalization?.phase !== "published"));
              if (released && (record?.finalization || (record?.intent !== "canceled" && old.error !== "Source changed; retry to accept the refreshed source."))) throw new Error("Released staging ownership cannot be resumed.");
              if (record?.delivery && record.finalization) {
                const published = await fs.lstat(old.destination).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
                if (published) {
                  await recoverPublished(old, root, record, (_role, handle, settlement) => this.queue.retainUncertain(jobId, handle, settlement), this.options.stagedCloseAdapter);
                  if (!["completed", "unverified"].includes(old.status)) { await this.persist(); throw new Error("Published destination could not be verified."); }
                  record.delivery.phase = "stage-cleanup-pending";
                  try { if (!record.delivery.stageAnchorRelease) await discardOwnedStage(record, (_role, handle, settlement) => this.queue.retainUncertain(jobId, handle, settlement), this.options.stagedCloseAdapter); old.stagingWarning = undefined; }
                  catch (error) { if (await this.queue.retainCloseError(jobId, error)) throw error; old.stagingWarning = "The verified output is safe, but its staged copy could not be removed."; }
                  if (requestId) this.state.receipts[requestId] = { fingerprint, jobId };
                  await this.persist();
                  if (!old.stagingWarning && !this.queue.hasUncertainOpen() && record.closeUncertainProcess === undefined && record.cleanup?.phase !== "in-flight" && ![...this.folderCandidates.values()].some(candidate => candidate.jobId === jobId)) await releaseStagedAnchors(old, record, () => this.persist(), (_role, handle, settlement) => this.queue.retainUncertain(jobId, handle, settlement), this.options.stagedCloseAdapter);
                  return;
                }
                if (record.finalization.phase !== "prepared") throw new Error("Published destination could not be verified.");
                delete record.finalization; record.delivery.phase = "copying"; await this.persist();
              }
              await this.queue.retry(jobId, this.source(d), this.cleanup(d, jobId), root, this.sourceIdentity(d));
              if (requestId) this.state.receipts[requestId] = { fingerprint, jobId };
              await this.persist();
            } catch (error) {
              await this.queue.retainCloseError(jobId, error);
              if (old.status === "queued") {
                old.status = "needs-attention"; old.error = "Could not save job state; download did not start.";
                await this.persist().catch(() => {}); this.emit();
              }
              throw error;
            } finally { this.queue.paused = this.closed || this.state.paused; if (!this.closed) this.queue.pump(); }
          });
          this.enqueueWrites = retry; await retry;
          return { jobId };
        } else {
          const file = await this.api.getFile(id(a), this.shutdownSignal.signal);
          this.ensureOpen();
          if (command === "downloadFile" && file.isFolder) throw new Error("Use ZIP download for folders.");
          if (command === "downloadZip") file.name += ".zip";
          const options = this.validateOptions(b);
          const dir = this.store.settings.downloadDirectory;
          d = { file, dir, root: dir, zip: command === "downloadZip", cleanup: options.deleteAfterDownload ?? this.store.settings.deleteAfterDownload, deleteSourceFolders: options.deleteSourceFolders ?? this.store.settings.deleteSourceFolders, folderCleanupKeep: options.deleteSourceFolders === false, folderCleanup: { ancestry: file.parentId && file.parentId !== "0" ? [file.parentId] : [], extensions: [], minSizeBytes: 0 }, speedLimitBytesPerSecond: options.speedLimitBytesPerSecond ?? this.store.settings.speedLimitBytesPerSecond, versionProtection: options.versionProtection, versionRetainCloud: options.deleteAfterDownload === false, versionCleanupManual: options.deleteAfterDownload === true ? "explicit" : "inherited" };
        }
        const jobId = await this.enqueue(d, requestId ? { requestId, fingerprint } : undefined, true);
        return { jobId };
      }
      case "cancelDownloads": if (a !== undefined && (!Array.isArray(a) || a.some(v => typeof v !== "string"))) throw new Error("Invalid jobs.");
        for (const job of this.queue.jobs) if ((a === undefined || (a as string[]).includes(job.id)) && (job.media?.status === "pending" || this.mediaFlights.has(job.id))) { const d = this.state.descriptions[job.id]; if (d) d.mediaCanceled = true; if (job.media?.status === "pending") job.media = { ...job.media, status: "needs-review", message: "Media cleanup was canceled." }; }
        for (const job of this.queue.jobs) if ((a === undefined || (a as string[]).includes(job.id)) && job.libraryVersion?.state === "checking" && job.status === "completed")
          job.libraryVersion = { ...job.libraryVersion, state: "needs-review", reason: "The version check was canceled. The existing copy was retained." };
        await this.queue.cancel(a as string[] | undefined); await this.persist(); return;
      case "pause": this.state.paused = true; this.queue.paused = true; await this.queue.pause(); await Promise.allSettled([...this.mediaTasks.values()]); this.emit(); return;
      case "resume": this.state.paused = false; this.queue.resume(); try { await this.persist(); } catch (error) { this.state.paused = true; this.queue.paused = true; throw error; } this.resetTimer(); this.ensureOpen(); this.queue.pump(); await this.resumeMediaMoves(); this.scheduleAutomaticMedia(); this.scheduleLibraryVersions(); this.scheduleVersionCleanup(this.now()); this.emit(); return;
      case "checkRules": return this.checkRules();
      case "selectDownloadRoot": {
        const root = this.roots.find(r => r.id === a); if (!root || (b !== undefined && typeof b !== "string")) throw new Error("Invalid download root.");
        const rel = (b as string | undefined) ?? ""; if (path.isAbsolute(rel) || rel.split(/[\\/]/).some(part => part === "..")) throw new Error("Invalid relative directory.");
        const dir = await this.validateDirectory(path.resolve(root.path, rel)); this.ensureOpen(); this.store.settings.downloadDirectory = dir; await this.store.save(); this.emit(); return this.snapshot();
      }
      case "reviewLibraryVersion": return this.reviewLibraryVersion(a, b);
      case "previewMedia": return this.previewMedia(a);
      case "listExistingMedia": return this.existingMedia.list(a);
      case "previewExistingMedia": return this.existingMedia.preview(a);
      case "applyExistingMedia": return this.existingMedia.apply(a);
      case "getExistingMediaOperation": return this.existingMedia.get(a);
      case "applyMedia": return this.applyMedia(a, b, args[2]);
      case "retryMediaSubtitles": return this.retryMediaSubtitles(a, b);
      case "saveMediaProviders": return this.saveMediaProviders(a);
      case "saveSettings": return this.saveSettings(a);
      case "prepareRuleDirectory": return this.prepareRuleDirectory(a);
      case "addRule": return this.addRule(a);
      case "updateRule": return this.addRule(b, a);
      case "removeRule": if (typeof a !== "string") throw new Error("Invalid rule."); this.rulesGeneration++; this.store.rules = this.store.rules.filter(r => r.id !== a); await this.store.save(); delete this.nextRuns[a]; this.emit(); return;
      case "beginAccountLink": return this.beginLink();
      case "cancelAccountLink": this.linkGeneration++; this.linkAbort?.abort(); this.connection = this.connectionBeforeLink; this.emit(); return;
      default: throw new Error("Unknown command.");
    }
  }
  private async saveSettings(input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid settings.");
    const next: Settings = { ...this.store.settings }; let token = this.store.token;
    for (const [key, value] of Object.entries(input)) {
      switch (key) {
        case "token": if (typeof value !== "string" || value.length > 4096) throw new Error("Invalid token."); token = value.trim(); break;
        case "downloadDirectory":
          next.downloadDirectory = await this.validateDirectory(value);
          if (!this.roots.length && await this.rememberLibraryRoot(next.downloadDirectory)) await this.persist();
          break;
        case "stagingDirectory": {
          if (value === "") { if (this.roots.length && this.stagingRoot) throw new Error("Staging directory must match the configured server directory."); next.stagingDirectory = ""; break; }
          if (this.roots.length) {
            if (!this.stagingRoot || typeof value !== "string" || !samePath(value, this.stagingRoot) || !samePath(await fs.realpath(value), this.stagingRoot)) throw new Error("Staging directory must match the configured server directory.");
            next.stagingDirectory = this.stagingRoot;
          } else next.stagingDirectory = await this.validateDirectory(value);
          if (process.platform === "win32" && next.stagingDirectory.startsWith("\\\\")) throw new Error("Staging must use engine-local storage.");
          break;
        }
        case "stageDownloads": if (typeof value !== "boolean") throw new Error("Invalid staging setting."); next.stageDownloads = value; break;
        case "stagingMaxBytes": if (!Number.isSafeInteger(value) || Number(value) <= 0) throw new Error("Invalid staging budget."); next.stagingMaxBytes = Number(value); break;
        case "stagingMinimumFreeBytes": if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error("Invalid staging reserve."); next.stagingMinimumFreeBytes = Number(value); break;
        case "speedLimitBytesPerSecond": if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error("Speed limit must be zero or a positive whole number of bytes per second."); next.speedLimitBytesPerSecond = Number(value); break;
        case "parallelDownloads": if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 20) throw new Error("Concurrency must be between 1 and 20."); next.parallelDownloads = Number(value); break;
        case "autoDownloadInterval": if (!Number.isInteger(value) || Number(value) < 10 || Number(value) > 86400) throw new Error("Interval must be between 10 and 86400 seconds."); next.autoDownloadInterval = Number(value); break;
        case "deleteSourceFolders": case "deleteAfterDownload": case "showToolTips": case "autoStartApplication": if (typeof value !== "boolean") throw new Error("Invalid setting."); (next as any)[key] = value; break;
        default: throw new Error("Unknown setting.");
      }
    }
    if (next.stageDownloads && (!next.stagingDirectory || (this.roots.length > 0 && !this.stagingRoot))) throw new Error("Configure an engine-local staging directory before enabling staging.");
    if (next.stageDownloads) {
      const authorized = this.roots.length ? this.stagingRoot : await this.validateDirectory(next.stagingDirectory);
      if (!authorized || !samePath(next.stagingDirectory, authorized) || !samePath(await fs.realpath(next.stagingDirectory), authorized)) throw new Error("Staging directory is not authorized on this engine.");
      await ensureSafeDirectory(authorized, authorized, false);
      if (!this.store.settings.stageDownloads || !samePath(this.store.settings.stagingDirectory, authorized)) await this.verifyStagingWritable(authorized);
    }
    const tokenChanged = token !== this.store.token;
    if (token && tokenChanged) { this.connection = { status: "checking" }; this.emit(); try { await this.api.validateToken(token); } catch { this.connection = { status: "error", message: "Could not validate the account." }; this.emit(); throw new Error("Could not validate the account."); } }
    this.ensureOpen();
    const previousSettings = this.store.settings, previousToken = this.store.token;
    if (next.stageDownloads && !previousSettings.stageDownloads && this.state.stagingNotice) {
      const notice = this.state.stagingNotice; delete this.state.stagingNotice;
      try { await this.persist(); } catch (error) { this.state.stagingNotice = notice; throw error; }
    }
    this.store.settings = next; this.store.token = token;
    try { await this.store.save(); } catch { this.store.settings = previousSettings; this.store.token = previousToken; throw new Error("Could not save settings."); }
    this.ensureOpen(); if (tokenChanged) this.connection = { status: token ? "connected" : "disconnected" };
    if (next.autoDownloadInterval !== previousSettings.autoDownloadInterval) { const now = this.now(); for (const rule of this.store.rules) if (!rule.schedule) this.nextRuns[rule.id] = this.nextRun(rule, now); }
    this.queue.pump(); this.emit(); return this.snapshot();
  }
  private validateOptions(value: unknown): DownloadOptions {
    if (value === undefined) return {};
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid download options.");
    const o = value as Record<string, unknown>;
    if (Object.keys(o).some(key => !["deleteSourceFolders", "deleteAfterDownload", "speedLimitBytesPerSecond", "versionProtection"].includes(key)) ||
        (o.versionProtection !== undefined && typeof o.versionProtection !== "boolean") ||
        (o.deleteAfterDownload !== undefined && typeof o.deleteAfterDownload !== "boolean") ||
        (o.deleteSourceFolders !== undefined && typeof o.deleteSourceFolders !== "boolean") ||
        (o.speedLimitBytesPerSecond !== undefined && (!Number.isSafeInteger(o.speedLimitBytesPerSecond) || Number(o.speedLimitBytesPerSecond) < 0))) throw new Error("Invalid download options.");
    return o as DownloadOptions;
  }
  private async prepareRuleDirectory(value: unknown) {
    if (typeof value !== "string" || !value || path.isAbsolute(value)) throw new Error("Enter a relative folder name.");
    const parts = value.split(/[\\/]/);
    if (parts.some(part => !part)) throw new Error("Enter a valid folder name.");
    for (const part of parts) safeName(part);
    const root = await this.validateDirectory(this.store.settings.downloadDirectory);
    const canonicalRoot = root;
    await ensureSafeDirectory(canonicalRoot, canonicalRoot);
    const dir = path.join(canonicalRoot, ...parts);
    await ensureSafeDirectory(canonicalRoot, dir);
    if (!this.roots.length) this.allowed.set(pathIdentity(dir), dir);
    return dir;
  }
  private async addRule(value: unknown, existingId?: unknown) {
    const r = value as Omit<AutoDownloadRule, "id">;
    if (!r || typeof r !== "object" || !Array.isArray(r.extensions) || r.extensions.some(e => typeof e !== "string" || !/^\.?[a-z0-9]+$/i.test(e)) || !Number.isSafeInteger(r.minSizeBytes) || r.minSizeBytes < 0 || typeof r.keepFolderStructure !== "boolean" || !validSchedule(r.schedule)) throw new Error("Invalid rule.");
    const options = this.validateOptions({ deleteSourceFolders: r.deleteSourceFolders, deleteAfterDownload: r.deleteAfterDownload, speedLimitBytesPerSecond: r.speedLimitBytesPerSecond });
    let index = -1;
    if (existingId !== undefined) { if (typeof existingId !== "string") throw new Error("Invalid rule."); index = this.store.rules.findIndex(rule => rule.id === existingId); if (index < 0) throw new Error("Rule not found."); }
    if (r.media !== undefined && !isMediaRule(r.media)) throw new Error("Invalid media rule.");
    const media = r.media === undefined && index >= 0 ? this.store.rules[index].media : r.media;
    if (r.versionProtection !== undefined && typeof r.versionProtection !== "boolean") throw new Error("Invalid rule.");
    const versionProtection = r.versionProtection ?? this.store.rules[index]?.versionProtection;
    const rule: AutoDownloadRule = { ...(versionProtection !== undefined ? { versionProtection } : {}), ...(media ? { media: structuredClone(media) } : {}), id: index < 0 ? randomUUID() : existingId as string, folderId: id(r.folderId), folderName: name(r.folderName), downloadDirectory: await this.validateDirectory(r.downloadDirectory), extensions: [...r.extensions], minSizeBytes: r.minSizeBytes, keepFolderStructure: r.keepFolderStructure, ...options, ...(r.schedule ? { schedule: structuredClone(r.schedule) } : {}) };
    this.ensureOpen(); const previous = [...this.store.rules];
    this.rulesGeneration++;
    if (index < 0) this.store.rules.push(rule); else this.store.rules[index] = rule;
    try { await this.store.save(); } catch { this.store.rules = previous; throw new Error("Could not save rule."); }
    if (index < 0 || JSON.stringify(previous[index].schedule) !== JSON.stringify(rule.schedule)) this.nextRuns[rule.id] = this.nextRun(rule, this.now());
    this.emit();
  }
  private mediaProviders(): MediaProviderInput {
    const saved = this.store.mediaProviders;
    return {
      tmdbToken: saved.tmdbToken || this.options.mediaProviders?.tmdbToken,
      openSubtitlesKey: saved.openSubtitlesKey || this.options.mediaProviders?.openSubtitlesKey,
    };
  }
  private languages(value: unknown): string[] {
    if (!Array.isArray(value) || value.length > 10 || value.some(item => !isMediaLanguage(item)) || new Set(value).size !== value.length) throw new Error("Invalid subtitle languages.");
    return [...value];
  }
  private async mediaJob(value: unknown) {
    if (typeof value !== "string") throw new Error("Invalid media job.");
    const job = this.queue.jobs.find(item => item.id === value), description = this.state.descriptions[value], record = this.state.recovery?.[value];
    if (!job || !description || !record || job.status !== "completed" || record.intent !== "run" || this.state.paused || !isMediaVideo(description.file.name) || record.mediaMove || record.cleanup?.phase === "in-flight" || [...this.folderCandidates.values()].some(item => item.jobId === value)) throw new Error("Media job is not available for editing.");
    await this.queue.waitUntilInactive(value);
    if (job.status !== "completed" || this.state.paused || record.intent !== "run") throw new Error("Media job is not available for editing.");
    const root = await this.validateDirectory(description.root);
    const proof = await verifyMediaFile(root, job.destination, record);
    return { job, description, record, root, proof };
  }
  private async previewMedia(value: unknown): Promise<MediaPreview> {
    const { job, description, root, proof } = await this.mediaJob(value);
    if (this.mediaFlights.has(job.id)) throw new Error("Media cleanup is already in progress.");
    const provider = this.mediaProviders();
    let matches: Awaited<ReturnType<typeof searchMedia>> = { identities: [] };
    let lookupFailed = false;
    if (provider.tmdbToken) try { matches = await searchMedia(description.file.name, provider.tmdbToken, this.options.transport ?? fetch, this.shutdownSignal.signal); } catch { lookupFailed = true; }
    if (await verifyMediaFile(root, job.destination, this.state.recovery![job.id]) !== proof) throw new Error("Media file changed; preview again.");
    const candidates: MediaPreview["candidates"] = [];
    let recommended: number | undefined;
    for (const [index, identity] of matches.identities.entries()) {
      try {
        const plan = planMedia(root, description.file.name, identity);
        if (index === matches.recommended) recommended = candidates.length;
        candidates.push({ identity, path: plan.destination, relativePath: path.relative(root, plan.destination) });
      } catch { /* An unsupported provider title must not block a manual filename. */ }
    }
    const message = !provider.tmdbToken ? "Configure a metadata provider to search for a match."
      : lookupFailed ? "Metadata lookup failed. Check the provider settings or choose a filename."
      : recommended === undefined ? "Check the match or choose a filename." : undefined;
    const preview: MediaPreview = { token: randomUUID(), originalName: description.file.name, currentPath: job.destination,
      destinationRoot: root, currentRelativePath: path.relative(root, job.destination), candidates, recommended, message };
    for (const [token, active] of this.mediaPreviews) if (active.jobId === job.id) this.mediaPreviews.delete(token);
    if (this.mediaPreviews.size >= 64) this.mediaPreviews.delete(this.mediaPreviews.keys().next().value!);
    this.mediaPreviews.set(preview.token, { jobId: job.id, proof, preview });
    return structuredClone(preview);
  }
  private async applyMedia(value: unknown, token: unknown, input: unknown): Promise<MediaResult> {
    const { job, description, record, root, proof } = await this.mediaJob(value);
    if (this.mediaFlights.has(job.id)) throw new Error("Media cleanup is already in progress.");
    if (typeof token !== "string") throw new Error("Media preview is stale; preview again.");
    const saved = this.mediaPreviews.get(token);
    if (!saved || saved.jobId !== job.id || saved.proof !== proof || !samePath(saved.preview.currentPath, job.destination)) throw new Error("Media preview is stale; preview again.");
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid media edit.");
    const edit = input as MediaEdit;
    const languages = this.languages(edit.languages);
    const previousMedia = job.media;
    let identity = previousMedia?.identity;
    let destination = job.destination;
    if (edit.mode === "match" || edit.mode === "keep") {
      if (edit.mode === "match" || edit.candidate !== undefined) {
        if (!Number.isInteger(edit.candidate) || !saved.preview.candidates[edit.candidate!]) throw new Error("Invalid media match.");
        identity = saved.preview.candidates[edit.candidate!].identity;
        if (edit.mode === "match") destination = saved.preview.candidates[edit.candidate!].path;
      }
    } else if (edit.mode === "rename") {
      if (typeof edit.filename !== "string" || path.extname(edit.filename).toLowerCase() !== path.extname(job.destination).toLowerCase()) throw new Error("Invalid media filename.");
      destination = path.join(path.dirname(job.destination), safeName(edit.filename));
    } else throw new Error("Invalid media edit.");
    if ((edit.mode === "match" || edit.mode === "rename") && edit.relativePath !== undefined) {
      const value = edit.relativePath;
      if (typeof value !== "string" || !value || path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) throw new Error("Invalid media destination.");
      const parts = value.split(/[\\/]/);
      try { for (const part of parts) safeName(part); } catch { throw new Error("Invalid media destination."); }
      if (path.extname(parts.at(-1)!).toLowerCase() !== path.extname(job.destination).toLowerCase()) throw new Error("Invalid media destination.");
      destination = path.join(root, ...parts);
    }
    if (!samePath(destination, job.destination)) {
      if (record.delivery && (record.delivery.stageAnchorRelease !== "released" || record.delivery.destinationAnchorRelease !== "released" || record.delivery.retiredDestinations?.some(item => item.release !== "released"))) throw new Error("Media job recovery is still active.");
      await ensureSafeDirectory(root, path.dirname(destination));
      const oldBase = path.parse(job.destination).name, newBase = path.parse(destination).name;
      const entries = await fs.readdir(path.dirname(job.destination));
      const companions: NonNullable<NonNullable<DownloadRecovery["mediaMove"]>["companions"]> = [];
      for (const entry of entries) {
        if (!entry.startsWith(`${oldBase}.`)) continue;
        const suffix = entry.slice(oldBase.length);
        if (!/^\.(?:nfo|(?:(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})?)(?:\.(?:forced|sdh|cc|alternate [2-9]))*(?:\.os-\d+)?\.)?(?:srt|ass|ssa|vtt|sub|idx))$/i.test(suffix)) continue;
        const from = path.join(path.dirname(job.destination), entry), to = path.join(path.dirname(destination), safeName(newBase + suffix));
        companions.push({ from, to, ...await companionProof(root, from) });
      }
      record.requestedDestination ??= path.join(description.dir, safeName(description.file.name));
      record.mediaMove = { from: job.destination, to: destination, phase: "prepared", companions }; await this.persist();
      await this.finishMediaMove(job, description, record, root);
    }
    this.mediaPreviews.delete(token);
    const previousSubtitles = previousMedia?.identity && identity && JSON.stringify(previousMedia.identity) === JSON.stringify(identity) ? previousMedia.subtitles : undefined;
    let result: MediaResult = { status: "ready", ...(identity ? { identity } : {}), ...(previousSubtitles ? { subtitles: previousSubtitles } : {}) };
    if (identity) try {
      const plan = planMedia(root, description.file.name, identity);
      const items = samePath(plan.destination, destination) ? plan.nfo
        : [{ path: path.join(path.dirname(destination), `${path.parse(destination).name}.nfo`), contents: plan.nfo.at(-1)!.contents }];
      await writeMediaNfo(root, items, async () => { await verifyMediaFile(root, destination, record); });
    } catch { result = { status: "needs-review", identity, message: "Metadata could not be saved without replacing an existing file." }; }
    if (identity && languages.length) result.subtitles = { ...previousSubtitles, ...await this.collectMedia(job, description, identity, languages, root) };
    job.media = result;
    await this.persist(); this.emit(); return structuredClone(job.media);
  }
  private async resumeMediaMoves() {
    for (const job of this.queue.jobs) {
      const record = this.state.recovery?.[job.id], description = this.state.descriptions[job.id];
      if (!record?.mediaMove || !description || record.intent !== "run") continue;
      try { const root = await this.validateDirectory(description.root); await this.finishMediaMove(job, description, record, root); job.status = "completed"; job.error = undefined; }
      catch { job.status = "needs-attention"; job.error = "Media edit requires recovery review."; }
      await this.persist();
    }
  }
  private async finishMediaMove(job: DownloadJob, description: Description, record: DownloadRecovery, root: string): Promise<void> {
    const move = record.mediaMove; if (!move) throw new Error("Media recovery is unavailable.");
    if (this.state.paused || record.intent !== "run") throw new Error("Media edit is paused.");
    if (record.delivery && (record.delivery.stageAnchorRelease !== "released" || record.delivery.destinationAnchorRelease !== "released" || record.delivery.retiredDestinations?.some(item => item.release !== "released"))) throw new Error("Media job recovery is still active.");
    await ensureSafeDirectory(root, path.dirname(move.from), false); await ensureSafeDirectory(root, path.dirname(move.to));
    const sourceBase = path.parse(move.from).name, targetBase = path.parse(move.to).name;
    const seen = new Set<string>();
    for (const item of move.companions ?? []) {
      const filename = path.basename(item.from), suffix = filename.slice(sourceBase.length);
      if (!filename.startsWith(`${sourceBase}.`) || !/^\.(?:nfo|(?:(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})?)(?:\.(?:forced|sdh|cc|alternate [2-9]))*(?:\.os-\d+)?\.)?(?:srt|ass|ssa|vtt|sub|idx))$/i.test(suffix) || !samePath(path.dirname(item.from), path.dirname(move.from)) || !samePath(item.to, path.join(path.dirname(move.to), targetBase + suffix)) || seen.has(pathIdentity(item.to))) throw new Error("Invalid media sidecar recovery.");
      seen.add(pathIdentity(item.to));
    }
    if (!samePath(job.destination, move.from) && !samePath(job.destination, move.to)) throw new Error("Media recovery path changed.");
    const sourceExists = await fs.lstat(move.from).then(() => true, (e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return false; throw e; });
    if (sourceExists) await verifyMediaFile(root, move.from, record);
    else if (move.phase !== "published" || !samePath(job.destination, move.to)) throw new Error("Media source is missing.");
    if (sourceExists) try { await fs.link(move.from, move.to); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    await verifyMediaFile(root, move.to, record);
    for (const item of move.companions ?? []) {
      await ensureSafeDirectory(root, path.dirname(item.from), false); await ensureSafeDirectory(root, path.dirname(item.to));
      const verify = async (file: string) => { const actual = await companionProof(root, file); if (actual.dev !== item.dev || actual.ino !== item.ino || actual.length !== item.length || actual.sha256 !== item.sha256) throw new Error("Media sidecar changed."); };
      const exists = await fs.lstat(item.from).then(() => true, (e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return false; throw e; });
      if (exists) { await verify(item.from); try { await fs.link(item.from, item.to); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; } }
      else if (move.phase !== "published" || !samePath(job.destination, move.to)) throw new Error("Media sidecar is missing.");
      await verify(item.to);
    }
    move.phase = "published"; await this.persist();
    job.destination = move.to; description.mediaDestination = move.to; record.mediaRenamed = true; await this.persist();
    if (this.state.paused || record.intent !== "run") throw new Error("Media edit is paused.");
    for (const item of move.companions ?? []) {
      const exists = await fs.lstat(item.from).then(() => true, (e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return false; throw e; });
      if (exists) { const actual = await companionProof(root, item.from); if (actual.dev !== item.dev || actual.ino !== item.ino || actual.length !== item.length || actual.sha256 !== item.sha256) throw new Error("Media sidecar changed."); await fs.unlink(item.from); }
    }
    if (sourceExists) { await verifyMediaFile(root, move.from, record); await fs.unlink(move.from); }
    delete record.mediaMove; await this.persist();
  }
  private async collectMedia(job: DownloadJob, description: Description, identity: MediaIdentity, languages: string[], root: string, existingController?: AbortController) {
    const key = this.mediaProviders().openSubtitlesKey;
    if (!key) return Object.fromEntries(languages.map(language => [language, { status: "unavailable" as const, saved: 0, message: "Configure a subtitle provider." }]));
    const controller = existingController ?? new AbortController();
    if (!existingController) this.mediaControllers.set(job.id, controller);
    const signal = AbortSignal.any([this.shutdownSignal.signal, controller.signal]);
    const record = this.state.recovery?.[job.id];
    const currentPath = job.destination;
    try {
      if (!record) throw new Error("Media job is not available for editing.");
      signal.throwIfAborted();
      return await collectSubtitles({ videoPath: currentPath, root, originalName: description.file.name, identity, languages, apiKey: key, fetcher: this.options.transport ?? fetch, signal, beforePublish: async () => {
        signal.throwIfAborted();
        if (this.state.paused || record.intent !== "run" || !samePath(job.destination, currentPath)) throw new Error("Media file changed; preview again.");
        await verifyMediaFile(root, currentPath, record);
        signal.throwIfAborted();
      } });
    } catch (error) {
      if (controller.signal.aborted || this.shutdownSignal.signal.aborted) throw new Error("Media cleanup was interrupted.");
      if (error instanceof Error && error.message === "Media publication verification failed.") throw new Error("Media file changed; preview again.");
      return Object.fromEntries(languages.map(language => [language, { status: "unavailable" as const, saved: 0, message: "Subtitle lookup failed." }]));
    } finally { if (!existingController && this.mediaControllers.get(job.id) === controller) this.mediaControllers.delete(job.id); }
  }
  private async retryMediaSubtitles(value: unknown, requested: unknown): Promise<MediaResult> {
    const { job, description, root } = await this.mediaJob(value); const languages = this.languages(requested);
    if (this.mediaFlights.has(job.id)) throw new Error("Media cleanup is already in progress.");
    if (!job.media?.identity) throw new Error("Choose a media match before searching for subtitles.");
    delete description.mediaCanceled;
    job.media.subtitles = { ...job.media.subtitles, ...await this.collectMedia(job, description, job.media.identity, languages, root) };
    await this.persist(); this.emit(); return structuredClone(job.media);
  }
  private async saveMediaProviders(value: unknown): Promise<EngineSnapshot> {
    if (!this.options.credentials.available()) throw new Error("Secure storage is unavailable for media credentials.");
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid media providers.");
    const input = value as Record<string, unknown>;
    if (!isMediaProviderInput(input)) throw new Error("Invalid media providers.");
    const previous = this.store.mediaProviders; this.store.mediaProviders = { ...previous, ...input } as MediaProviderInput;
    try { await this.store.save(); } catch { this.store.mediaProviders = previous; throw new Error("Could not save media providers."); }
    this.emit(); return this.snapshot();
  }
  private scheduleAutomaticMedia() {
    for (const job of this.queue.jobs) {
      const d = this.state.descriptions[job.id];
      if (job.status !== "completed" || job.media?.status !== "pending" || !d?.mediaIdentity || d.mediaCanceled || this.mediaFlights.has(job.id) || this.state.paused || this.state.recovery?.[job.id]?.cleanup?.phase === "in-flight" || [...this.folderCandidates.values()].some(item => item.jobId === job.id)) continue;
      let plannedPaths = [job.destination];
      try { plannedPaths = plannedPaths.concat(planMedia(d.root, d.file.name, d.mediaIdentity).nfo.map(item => item.path)); } catch { /* Existing media handling reports invalid plans. */ }
      if (this.mediaPathsOverlap(plannedPaths)) continue;
      this.mediaFlights.add(job.id);
      const controller = new AbortController(); this.mediaControllers.set(job.id, controller);
      const work = (async () => {
        try {
          const context = await this.mediaJob(job.id);
          const plan = planMedia(context.root, d.file.name, d.mediaIdentity!);
          if (this.state.paused || context.record.intent !== "run" || controller.signal.aborted) return;
          await verifyMediaFile(context.root, job.destination, context.record);
          if (controller.signal.aborted) return;
          let nfoOccupied = false;
          try {
            await writeMediaNfo(context.root, plan.nfo, async () => {
              controller.signal.throwIfAborted();
              if (this.state.paused || context.record.intent !== "run") throw new Error("Media cleanup was interrupted.");
              await verifyMediaFile(context.root, job.destination, context.record);
              controller.signal.throwIfAborted();
            });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            nfoOccupied = true;
          }
          if (controller.signal.aborted || this.state.paused) return;
          const subtitles = d.media?.languages.length ? await this.collectMedia(job, d, d.mediaIdentity!, d.media.languages, context.root, controller) : undefined;
          if (controller.signal.aborted || this.state.paused) return;
          job.media = {
            status: nfoOccupied ? "needs-review" : "ready",
            identity: d.mediaIdentity,
            ...(nfoOccupied ? { message: "Existing metadata was kept." } : {}),
            ...(subtitles ? { subtitles } : {}),
          };
        } catch { if (!controller.signal.aborted && !this.state.paused) job.media = { status: "needs-review", identity: d.mediaIdentity, message: "Media cleanup needs review." }; }
        await this.persist(); this.emit();
      })().finally(() => { this.mediaFlights.delete(job.id); if (this.mediaControllers.get(job.id) === controller) this.mediaControllers.delete(job.id); });
      this.mediaTasks.set(job.id, work);
      void work.finally(() => { if (this.mediaTasks.get(job.id) === work) this.mediaTasks.delete(job.id); }).catch(() => {});
      this.track(work).catch(() => {});
    }
  }

  private async beginLink(): Promise<{ url: string; expiresAt: string }> {
    if (this.connection.status === "connecting") throw new Error("A connection is already in progress.");
    const generation = ++this.linkGeneration; this.linkAbort = new AbortController(); this.connectionBeforeLink = { ...this.connection }; this.connection = { status: "connecting" }; this.emit();
    let resolveLink!: (value: { url: string; expiresAt: string }) => void;
    let rejectLink!: (error: Error) => void;
    const result = new Promise<{ url: string; expiresAt: string }>((resolve, reject) => { resolveLink = resolve; rejectLink = reject; });
    const linking = connectDevice(async url => { if (generation !== this.linkGeneration) throw new Error("Connection canceled."); resolveLink({ url, expiresAt: new Date(Date.now() + 120000).toISOString() }); }, undefined, this.options.transport, this.linkAbort.signal).then(async token => {
      if (generation !== this.linkGeneration || this.closed) return;
      await this.api.validateToken(token);
      if (generation !== this.linkGeneration || this.closed) return;
      const previous = this.store.token; this.store.token = token;
      try { await this.store.save(); } catch { this.store.token = previous; throw new Error("Could not save the account connection."); }
      this.connection = { status: "connected" }; this.emit();
    }).catch(() => { rejectLink(new Error("Could not connect the account.")); if (generation === this.linkGeneration && !this.closed) { this.connection = { status: "error", message: "Could not connect the account." }; this.emit(); } });
    this.track(linking);
    return result;
  }
  async close() {
    if (this.closing) return this.closing;
    this.closed = true; this.linkGeneration++; this.linkAbort?.abort(); this.shutdownSignal.abort();
    if (this.timer) clearInterval(this.timer); if (this.progressTimer) clearTimeout(this.progressTimer);
    this.queue.paused = true;
    const drain = (async () => {
      await Promise.allSettled([this.queue.stopActive(), ...this.pending]);
      await Promise.allSettled([this.enqueueWrites]);
      await this.queue.reconcileSettledCloses();
      await this.persist();
      if (this.queue.hasUncertainOpen()) throw new Error("A download file could not be safely closed; state ownership remains held.");
      await this.releaseLock?.(); this.releaseLock = undefined;
      this.listeners.clear();
    })();
    // If shutdown times out, retain ownership until the outstanding work and flush finish.
    const closing = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Engine shutdown timed out; state ownership remains held until work stops.")), 35000);
      drain.then(() => { clearTimeout(timer); if (this.closing === closing) this.closing = Promise.resolve(); resolve(); }, error => { clearTimeout(timer); if (this.closing === closing) this.closing = undefined; reject(error); });
    });
    this.closing = closing;
    return closing;
  }
}
export async function createEngine(options: EngineOptions): Promise<ApplicationEngine> { return ApplicationEngine.create(options); }
