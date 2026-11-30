export type LibraryVersionState = "already-downloaded" | "kept-existing" | "checking" | "needs-review" | "upgraded" | "restored" | "overridden";
export type LibraryCleanupState = "scheduled" | "held" | "removed" | "kept" | "unknown";

export interface LibraryVersionDecision {
  state: LibraryVersionState;
  reason?: string;
  retainedName?: string;
  canDownload?: boolean;
  canReplace?: boolean;
  canRestore?: boolean;
  cleanup?: { state: LibraryCleanupState; dueAt: string };
}

export function isLibraryVersionDecision(value: unknown): value is LibraryVersionDecision {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const decision = value as LibraryVersionDecision;
  const cleanup = decision.cleanup;
  return ["already-downloaded", "kept-existing", "checking", "needs-review", "upgraded", "restored", "overridden"].includes(decision.state) &&
    (decision.reason === undefined || (typeof decision.reason === "string" && decision.reason.length <= 240)) &&
    (decision.retainedName === undefined || (typeof decision.retainedName === "string" && decision.retainedName.length <= 255)) &&
    [decision.canDownload, decision.canReplace, decision.canRestore].every(option => option === undefined || typeof option === "boolean") &&
    (cleanup === undefined || (!!cleanup && ["scheduled", "held", "removed", "kept", "unknown"].includes(cleanup.state) &&
      typeof cleanup.dueAt === "string" && Number.isFinite(Date.parse(cleanup.dueAt))));
}
