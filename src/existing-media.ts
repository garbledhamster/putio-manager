import type { MediaIdentity, SubtitleOutcome } from "./media";

export interface ExistingMediaLocation { rootId: string; relativePath: string }
export interface ExistingMediaListing extends ExistingMediaLocation {
  entries: { name: string; relativePath: string; kind: "directory" | "video" }[];
  incomplete: boolean;
}
export interface ExistingMediaPreviewInput extends ExistingMediaLocation {
  identity?: MediaIdentity;
  discoveryToken?: string;
  candidate?: number;
  destinationRelativePath?: string;
  writeMetadata: boolean;
  languages: string[];
  query?: string;
  kind?: "movie" | "episode";
  season?: number;
  episode?: number;
}
export interface ExistingMediaPreview {
  token: string; currentPath: string; currentRelativePath: string; destinationRelativePath: string;
  candidates: { identity: MediaIdentity; relativePath: string }[]; recommended?: number;
  metadataPaths: string[]; companions: string[]; collisions: string[]; message?: string;
}
export interface ExistingMediaApply { operationId: string; previewToken: string }
export interface ExistingMediaOperation {
  operationId: string; status: "in-progress" | "complete" | "needs-review";
  destinationRelativePath?: string; metadataPaths?: string[];
  message?: string; subtitles?: Record<string, SubtitleOutcome>;
}
