export type MediaProviderName = "tmdb" | "openSubtitles";

export function mediaProviderPage(provider: unknown): string {
  switch (provider) {
    case "tmdb": return "https://www.themoviedb.org/settings/api";
    case "openSubtitles": return "https://www.opensubtitles.com/en/consumers";
    default: throw new Error("Choose a supported media provider.");
  }
}

export interface MediaIdentity {
  kind: "movie" | "episode";
  title: string;
  year?: number;
  tmdbId: number;
  imdbId?: string;
  season?: number;
  episode?: number;
  episodeTitle?: string;
  episodeTmdbId?: number;
}

export interface MediaRule {
  enabled: boolean;
  languages: string[];
}

export interface MediaProviderReadiness {
  metadata: boolean;
  subtitles: boolean;
}

export interface MediaProviderInput {
  tmdbToken?: string;
  openSubtitlesKey?: string;
}

export interface SubtitleOutcome {
  status: "complete" | "partial" | "unavailable";
  saved: number;
  message?: string;
}

export interface MediaResult {
  status: "pending" | "needs-review" | "ready";
  identity?: MediaIdentity;
  message?: string;
  subtitles?: Record<string, SubtitleOutcome>;
}

export interface MediaPreview {
  token: string;
  originalName: string;
  currentPath: string;
  destinationRoot?: string;
  currentRelativePath?: string;
  candidates: { identity: MediaIdentity; path: string; relativePath?: string }[];
  recommended?: number;
  message?: string;
}

export type MediaEdit =
  | { mode: "match"; candidate: number; relativePath?: string; languages: string[] }
  | { mode: "rename"; filename: string; relativePath?: string; languages: string[] }
  | { mode: "keep"; candidate?: number; languages: string[] };

export function isMediaLanguage(value: unknown): value is string {
  return typeof value === "string" && /^[a-z]{2,3}(?:-[a-z]{2})?$/.test(value);
}

export function isMediaRule(value: unknown): value is MediaRule {
  if (!value || typeof value !== "object") return false;
  const rule = value as MediaRule;
  return typeof rule.enabled === "boolean" && Array.isArray(rule.languages) &&
    rule.languages.length <= 10 && rule.languages.every(isMediaLanguage) &&
    new Set(rule.languages).size === rule.languages.length;
}

export function isMediaProviderInput(value: unknown): value is MediaProviderInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, credential]) =>
    (key === "tmdbToken" || key === "openSubtitlesKey") &&
    typeof credential === "string" && credential.length <= 4096 &&
    /^[A-Za-z0-9._~-]*$/.test(credential));
}
