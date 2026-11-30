import type { RemoteFile } from "../shared";
import type { LibraryCopy } from "./library-version-detection";

const WEEK = 7 * 24 * 60 * 60 * 1000;
export type CleanupDisposition = "duplicate" | "inferior" | "tie";
export type CleanupState = "pending" | "held" | "in-flight" | "canceled" | "removed";
export interface CleanupSource { id: string; size: number; sha1?: string; updatedAt?: string; crc32?: string }
export interface CleanupReceipt {
  accountId: string; source: CleanupSource; retained: LibraryCopy; disposition: CleanupDisposition;
  dueAt: number; state: CleanupState; reason?: string;
}
export interface CleanupSnapshot { dueAt: number; state: CleanupState; reason?: string }
export interface CleanupDependencies {
  getAccount(): Promise<string | undefined>;
  /** Null means an authoritative not-found response for this exact ID; throw for uncertainty. */
  getFile(id: string): Promise<RemoteFile | null>;
  verifyLocal(copy: LibraryCopy): Promise<boolean>;
  /** Freshly checks pause, cleanup authorization, retention and manual overrides. */
  allowed(receipt: CleanupReceipt): Promise<boolean>;
  persist(receipt: CleanupReceipt): Promise<void>;
  deleteFile(id: string): Promise<void>;
}
function sourceOf(file: RemoteFile): CleanupSource | undefined {
  if (!file.id || file.isFolder !== false || file.isShared !== false || file.sizeKnown === false || !Number.isSafeInteger(file.size) || file.size < 0) return;
  const sha1 = file.sha1 && /^[a-f\d]{40}$/i.test(file.sha1) ? file.sha1.toLowerCase() : undefined;
  const crc32 = file.crc32 && /^[a-f\d]{8}$/i.test(file.crc32) ? file.crc32.toLowerCase() : undefined;
  const updatedAt = file.updatedAt && Number.isFinite(Date.parse(file.updatedAt)) ? file.updatedAt : undefined;
  if (!sha1 && !(crc32 && updatedAt)) return;
  return { id: file.id, size: file.size, ...(sha1 ? { sha1 } : { crc32, updatedAt }) };
}
function sameSource(expected: CleanupSource, file: RemoteFile): boolean {
  const actual = sourceOf(file);
  if (!actual || actual.id !== expected.id || actual.size !== expected.size) return false;
  if (expected.sha1) return actual.sha1 === expected.sha1;
  // Compare raw metadata even when the provider has since added a strong digest.
  return !!expected.crc32 && !!expected.updatedAt && file.crc32?.toLowerCase() === expected.crc32 && file.updatedAt === expected.updatedAt;
}
/** Call only for an authorized, confirmed skip. Persist once per account and source ID. */
export function createCleanupReceipt(accountId: string, file: RemoteFile, retained: LibraryCopy, now: number, disposition: CleanupDisposition): CleanupReceipt {
  const source = sourceOf(file);
  const eligible = !!accountId && !!source && Number.isFinite(now) && ["duplicate", "inferior", "tie"].includes(disposition);
  return { accountId, source: source ?? { id: file.id, size: file.size }, retained, disposition, dueAt: now + WEEK,
    state: eligible ? "pending" : "held", ...(eligible ? {} : { reason: "Source evidence is incomplete." }) };
}
/** Safe for presentation outside the engine: no account, source identity, or local path. */
export function cleanupSnapshot(receipt: CleanupReceipt): CleanupSnapshot {
  return { dueAt: receipt.dueAt, state: receipt.state, ...(receipt.reason ? { reason: receipt.reason } : {}) };
}
export class LibraryVersionCleanup {
  private queue: Promise<void> = Promise.resolve();
  private latest = new Map<string, CleanupReceipt>();
  private keepRequested = new Set<string>();
  private key(receipt: CleanupReceipt): string { return JSON.stringify([receipt.accountId, receipt.source.id]); }
  constructor(private readonly deps: CleanupDependencies) {}
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn, fn);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
  private async save(receipt: CleanupReceipt, state: CleanupState, reason?: string): Promise<CleanupReceipt> {
    const next = { ...receipt, state, reason };
    await this.deps.persist(next);
    this.latest.set(this.key(next), next);
    return next;
  }
  keep(receipt: CleanupReceipt): Promise<CleanupReceipt> {
    // Latch before joining the queue so a waiting process can see this intent.
    this.keepRequested.add(this.key(receipt));
    return this.serial(async () => {
      receipt = this.latest.get(this.key(receipt)) ?? receipt;
      return receipt.state === "removed" || receipt.state === "in-flight" || receipt.state === "canceled" ? receipt : this.save(receipt, "canceled", "Kept on put.io.");
    });
  }
  process(receipt: CleanupReceipt, now: number): Promise<CleanupReceipt> {
    return this.serial(async () => {
      receipt = this.latest.get(this.key(receipt)) ?? receipt;
      if (receipt.state === "removed" || receipt.state === "canceled") return receipt;
      const d = this.deps;
      try {
        if (!receipt.accountId || await d.getAccount() !== receipt.accountId) return this.save(receipt, receipt.state === "in-flight" ? "in-flight" : "held", "Account unavailable or changed.");
        if (receipt.state === "in-flight") {
          const existing = await d.getFile(receipt.source.id);
          if (await d.getAccount() !== receipt.accountId) return this.save(receipt, "in-flight", "Account unavailable or changed.");
          return existing === null ? this.save(receipt, "removed") : this.save(receipt, "in-flight", "Delete outcome is unknown.");
        }
        if (now < receipt.dueAt) return receipt;
        if (!Number.isFinite(now) || !Number.isFinite(receipt.dueAt) || !receipt.source.id || !receipt.retained || !["duplicate", "inferior", "tie"].includes(receipt.disposition)) return this.save(receipt, "held", "Cleanup evidence is incomplete.");
        if (!await d.allowed(receipt)) return this.save(receipt, "held", "Cleanup is paused or not authorized.");
        const file = await d.getFile(receipt.source.id);
        if (!file || !sameSource(receipt.source, file)) return this.save(receipt, "held", "Source is unavailable, shared, or changed.");
        if (!await d.verifyLocal(receipt.retained)) return this.save(receipt, "held", "Retained library copy is unavailable or changed.");
        if (await d.getAccount() !== receipt.accountId || !await d.allowed(receipt)) return this.save(receipt, "held", "Account or cleanup authorization changed.");
        if (this.keepRequested.has(this.key(receipt))) return this.save(receipt, "canceled", "Kept on put.io.");
        const inFlight = await this.save(receipt, "in-flight", "Delete outcome is unknown.");
        receipt = inFlight;
        // The local hash may take time. Re-read the exact cloud object just before dispatch.
        let latest: RemoteFile | null;
        try { latest = await d.getFile(inFlight.source.id); }
        catch { return this.save(inFlight, "held", "Source could not be rechecked before removal."); }
        if (!latest || !sameSource(inFlight.source, latest)) return this.save(inFlight, "held", "Source is unavailable, shared, or changed.");
        if (await d.getAccount() !== receipt.accountId || !await d.allowed(inFlight)) return this.save(inFlight, "held", "Account or cleanup authorization changed.");
        if (this.keepRequested.has(this.key(inFlight))) return this.save(inFlight, "canceled", "Kept on put.io.");
        try { await d.deleteFile(receipt.source.id); } catch { return inFlight; }
        if (await d.getAccount() !== receipt.accountId) return inFlight;
        return this.save(inFlight, "removed");
      } catch {
        // A persisted in-flight operation remains in-flight: never infer deletion or retry it.
        if (receipt.state === "in-flight") return receipt;
        return this.save(receipt, "held", "Cleanup checks are unavailable.");
      }
    });
  }
}
