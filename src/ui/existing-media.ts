import { presentUserError } from "./user-messages.js";
import type { Snapshot, PutioBridge } from "../shared";
import type { MediaIdentity } from "../media";
import type { ExistingMediaListing, ExistingMediaPreview, ExistingMediaOperation } from "../existing-media";

type Entry = ExistingMediaListing["entries"][number];
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => { const result = document.createElement(tag); if (text !== undefined) result.textContent = text; return result; };
const languages: [string, string][] = [["en", "English"], ["es", "Spanish"], ["fr", "French"], ["de", "German"], ["it", "Italian"], ["pt", "Portuguese"], ["ja", "Japanese"]];
const identityLabel = (id: MediaIdentity) => `${id.title}${id.year ? ` (${id.year})` : ""}${id.kind === "episode" ? ` Â· Season ${id.season}, episode ${id.episode}${id.episodeTitle ? ` Â· ${id.episodeTitle}` : ""}` : " Â· Movie"} Â· TMDB ${id.tmdbId}`;

/** Independent local-library editor; no cloud actions or Downloader defaults are changed. */
export class ExistingMediaView {
  private api: PutioBridge;
  private host?: HTMLElement;
  private snapshot?: Snapshot;
  private openSettings?: () => void;
  private engine = "";
  private mode = "";
  private connection = "";
  private root = "";
  private folder = "";
  private listing?: ExistingMediaListing;
  private loading = false;
  private error = "";
  private generation = 0;
  private selected?: Entry;
  private discovery?: ExistingMediaPreview;
  private preview?: ExistingMediaPreview;
  private identity?: MediaIdentity;
  private destination = "";
  private metadata = false;
  private selectedLanguages = new Set<string>();
  private operationId = "";
  private operationToken = "";
  private operationEpoch = "";
  private absentAfterRestart = false;
  private receipt?: ExistingMediaOperation;
  private working = false;
  private query = "";
  private kind: "movie" | "episode" = "movie";
  private season = "";
  private episode = "";
  constructor(api: PutioBridge) { this.api = api; }

  deactivate() { if (this.host) { this.host = undefined; this.generation++; this.loading = false; this.working = false; } }

  render(host: HTMLElement, snapshot: Snapshot, openSettings: () => void) {
    this.host = host; this.snapshot = snapshot; this.openSettings = openSettings;
    const mode = snapshot.target?.mode ?? "local";
    const engine = snapshot.engine?.id ? `${mode}:${snapshot.engine.id}` : this.mode === mode && this.engine ? this.engine : `${mode}:pending`;
    this.mode = mode;
    if (engine !== this.engine) {
      this.generation++; this.engine = engine; this.folder = ""; this.listing = undefined; this.selected = undefined; this.preview = undefined; this.discovery = undefined; this.error = "";
      this.root = snapshot.target?.mode === "remote" ? snapshot.roots?.[0]?.id ?? "" : "local-download";
      this.operationId = ""; this.operationToken = ""; this.operationEpoch = ""; this.absentAfterRestart = false;
      try { const saved = JSON.parse(localStorage.getItem(`existing-media-operation:${engine}`) ?? "null"); if (saved && typeof saved.id === "string" && typeof saved.token === "string") { this.operationId = saved.id; this.operationToken = saved.token; this.operationEpoch = typeof saved.epoch === "string" ? saved.epoch : ""; } } catch { /* No valid recoverable operation. */ }
      this.receipt = undefined;
    }
    if (snapshot.target?.status !== this.connection) {
      this.connection = snapshot.target?.status ?? "";
      this.generation++; this.loading = false; this.working = false; this.listing = undefined; this.error = "";
    }
    if (!this.root && snapshot.target?.mode === "remote") this.root = snapshot.roots?.[0]?.id ?? "";
    this.draw();
    if (snapshot.existingMediaSupported && !this.listing && !this.loading && !this.error && this.root && snapshot.target?.status === "connected") void this.browse();
  }
  private button(label: string, fn: () => void, id?: string) { const b = el("button", label); b.type = "button"; if (id) b.id = id; b.addEventListener("click", fn); return b; }
  private draw() {
    const host = this.host, state = this.snapshot; if (!host || !state) return;
    host.replaceChildren(); const section = el("section"); section.className = "existing-media"; host.append(section);
    section.append(el("h1", "Media Manager"));
    if (state.target?.status !== "connected") { section.append(el("p", "The selected engine is offline. Reconnect it in Settings before editing files."), this.button("Open Settings", () => this.openSettings?.())); return; }
    if (!state.existingMediaSupported || typeof this.api.listExistingMedia !== "function") { section.append(el("p", "This engine does not support Media Manager. Update the engine to continue.")); return; }
    if (state.target?.mode === "remote" && state.roots?.length) {
      const label = el("label", "Destination "); const select = el("select"); select.id = "existing-root";
      for (const root of state.roots) { const option = el("option", root.label); option.value = root.id; option.selected = root.id === this.root; select.append(option); }
      select.addEventListener("change", () => { this.root = select.value; this.folder = ""; this.selected = undefined; void this.browse(); }); label.append(select); section.append(label);
    }
    if (!this.root) { section.append(el("p", "No approved destination is available on this engine."), this.button("Open destination settings", () => this.openSettings?.())); return; }
    const location = el("div"); location.className = "existing-location";
    const rootLabel = state.target?.mode === "remote" ? state.roots?.find(root => root.id === this.root)?.label ?? "Remote destination" : state.settings.downloadDirectory || "Local destination";
    location.append(el("strong", this.folder ? `${rootLabel} / ${this.folder}` : rootLabel));
    if (this.folder) location.append(this.button("Back", () => { this.folder = this.folder.split(/[\\/]/).slice(0, -1).join("/"); this.selected = undefined; void this.browse(); }, "existing-back"));
    location.append(this.button("Refresh", () => void this.browse(), "existing-refresh"), this.button("Destination settings", () => this.openSettings?.())); section.append(location);
    const status = el("p", this.loading ? "Loading folderâ€¦" : this.error); status.setAttribute("role", this.error ? "alert" : "status"); section.append(status);
    if (this.listing?.incomplete) section.append(el("p", "This listing is incomplete. Narrow the folder or check access before editing."));
    if (this.listing && !this.listing.entries.length && !this.loading) section.append(el("p", "No folders or videos found here."));
    const list = el("ul"); list.className = "existing-list";
    for (const entry of this.listing?.entries ?? []) {
      const item = el("li"); const action = this.button(`${entry.kind === "directory" ? "Open folder" : "Edit video"}: ${entry.name}`, () => {
        if (entry.kind === "directory") { this.folder = entry.relativePath; this.selected = undefined; void this.browse(); }
        else void this.select(entry);
      }); action.dataset.existingPath = entry.relativePath; item.append(action); list.append(item);
    }
    section.append(list);
    if (this.operationId) {
      const recovery = el("div"); recovery.className = "existing-recovery";
      const missingSubtitles = Object.values(this.receipt?.subtitles ?? {}).some(outcome => outcome.status !== "complete");
      if (this.receipt) {
        const summary = this.receipt.status === "complete" && missingSubtitles ? "complete Â· Some subtitles need attention" : this.receipt.status;
        const result = el("div"); result.className = "existing-result"; result.setAttribute("role", "status");
        result.append(el("p", `${summary}${this.receipt.message ? ` Â· ${this.receipt.message}` : ""}`));
        if (this.receipt.destinationRelativePath) result.append(el("p", `Result: ${this.receipt.destinationRelativePath}`));
        if (this.receipt.metadataPaths?.length) result.append(el("p", `Metadata: ${this.receipt.metadataPaths.join(" Â· ")}`));
        for (const [language, outcome] of Object.entries(this.receipt.subtitles ?? {})) result.append(el("p", `${language}: ${outcome.status}${outcome.message ? ` Â· ${outcome.message}` : ""}`));
        recovery.append(result);
      }
      recovery.append(el("p", `Last operation: ${this.operationId}`), this.button("Check operation status", () => void this.recover(), "existing-recover"));
      if (!this.receipt || this.receipt.status === "needs-review" || missingSubtitles) recovery.append(this.button(missingSubtitles ? "Retry missing subtitles" : "Retry same operation", () => void this.retry(), "existing-retry"));
      if (this.receipt?.status === "complete" || this.absentAfterRestart) recovery.append(this.button(this.absentAfterRestart ? "Discard absent operation" : "Dismiss completed operation", () => this.forgetOperation(), "existing-dismiss"));
      section.append(recovery);
    }
    if (this.selected) this.drawEditor(section);
  }
  private async browse() {
    const generation = ++this.generation; this.loading = true; this.error = ""; this.listing = undefined; this.draw();
    try { const listing = await this.api.listExistingMedia({ rootId: this.root, relativePath: this.folder }); if (generation === this.generation) this.listing = listing; }
    catch (error) { if (generation === this.generation) this.error = presentUserError(error, { host: this.snapshot?.target?.mode }).message; }
    finally { if (generation === this.generation) { this.loading = false; this.draw(); document.getElementById("existing-back")?.focus(); } }
  }
  private async select(entry: Entry) {
    this.selected = entry; this.destination = entry.relativePath; this.identity = undefined; this.discovery = undefined; this.preview = undefined; this.metadata = false; this.query = ""; this.kind = "movie"; this.season = ""; this.episode = ""; this.selectedLanguages.clear(); this.error = ""; this.working = true; this.draw();
    const generation = this.generation;
    try { const result = await this.api.previewExistingMedia({ rootId: this.root, relativePath: entry.relativePath, writeMetadata: false, languages: [] }); if (generation === this.generation && this.selected === entry) this.discovery = result; }
    catch (error) { if (generation === this.generation) this.error = `Match lookup failed: ${presentUserError(error, { host: this.snapshot?.target?.mode }).message}. You can still rename this file.`; }
    finally { if (generation === this.generation) { this.working = false; this.draw(); document.getElementById("existing-destination")?.focus(); } }
  }
  private drawEditor(section: HTMLElement) {
    const editor = el("section"); editor.className = "existing-editor"; editor.append(el("h2", `Edit ${this.selected!.name}`), el("p", `Current: ${this.selected!.relativePath}`));
    if (this.working) editor.append(el("p", "Workingâ€¦"));
    if (this.discovery?.message) editor.append(el("p", this.discovery.message));
    const search = el("fieldset"); search.append(el("legend", "Find a movie or episode"));
    const queryLabel = el("label", "Title "); const query = el("input"); query.id = "existing-query"; query.value = this.query; query.addEventListener("input", () => { this.query = query.value; }); queryLabel.append(query); search.append(queryLabel);
    const kindLabel = el("label", "Type "); const kind = el("select"); kind.id = "existing-kind"; for (const [value, title] of [["movie", "Movie"], ["episode", "TV episode"]]) { const option = el("option", title); option.value = value; option.selected = this.kind === value; kind.append(option); } kind.addEventListener("change", () => { this.kind = kind.value as "movie" | "episode"; this.draw(); }); kindLabel.append(kind); search.append(kindLabel);
    if (this.kind === "episode") for (const field of ["season", "episode"] as const) { const fieldLabel = el("label", field === "season" ? "Season " : "Episode "); const value = el("input"); value.id = `existing-${field}`; value.type = "number"; value.min = "0"; value.value = this[field]; value.addEventListener("input", () => { this[field] = value.value; }); fieldLabel.append(value); search.append(fieldLabel); }
    const lookup = this.button("Search for identity", () => void this.lookup(), "existing-lookup"); lookup.disabled = this.working; search.append(lookup); editor.append(search);
    if (this.discovery?.candidates.length) {
      const label = el("label", "Confirm identity "); const select = el("select"); select.id = "existing-identity";
      const none = el("option", "No identity selected"); none.value = ""; select.append(none);
      this.discovery.candidates.forEach((candidate, index) => { const option = el("option", identityLabel(candidate.identity)); option.value = String(index); option.selected = this.identity === candidate.identity; select.append(option); });
      select.addEventListener("change", () => { const candidate = this.discovery?.candidates[Number(select.value)]; this.identity = select.value === "" ? undefined : candidate?.identity; this.preview = undefined; this.draw(); }); label.append(select); editor.append(label);
      const suggestion = this.discovery.candidates.find(c => c.identity === this.identity)?.relativePath;
      if (suggestion) editor.append(this.button("Use suggested destination", () => { this.destination = suggestion; this.preview = undefined; this.draw(); }));
    } else if (!this.working) editor.append(el("p", "No confirmed match. Rename remains available; metadata and subtitles may need a match."));
    const label = el("label", "Destination relative to selected root "); const input = el("input"); input.id = "existing-destination"; input.value = this.destination; input.addEventListener("input", () => { this.destination = input.value; this.invalidate(); }); label.append(input); editor.append(label);
    editor.append(this.button("Keep current path", () => { this.destination = this.selected!.relativePath; this.preview = undefined; this.draw(); }));
    const metadata = el("label"); const check = el("input"); check.id = "existing-metadata"; check.type = "checkbox"; check.checked = this.metadata; check.addEventListener("change", () => { this.metadata = check.checked; this.invalidate(); }); metadata.append(check, document.createTextNode(" Write metadata for the confirmed identity")); editor.append(metadata);
    const group = el("fieldset"); group.append(el("legend", "Subtitles"));
    for (const [code, name] of languages) { const choice = el("label"); const checkbox = el("input"); checkbox.id = `existing-language-${code}`; checkbox.type = "checkbox"; checkbox.checked = this.selectedLanguages.has(code); checkbox.addEventListener("change", () => { checkbox.checked ? this.selectedLanguages.add(code) : this.selectedLanguages.delete(code); this.invalidate(); }); choice.append(checkbox, document.createTextNode(name)); group.append(choice); }
    editor.append(group);
    const preview = this.button("Preview changes", () => void this.prepare(), "existing-preview"); preview.disabled = this.working; editor.append(preview, this.button("Cancel", () => { const path = this.selected?.relativePath; this.selected = undefined; this.preview = undefined; this.draw(); [...(this.host?.querySelectorAll<HTMLButtonElement>("[data-existing-path]") ?? [])].find(button => button.dataset.existingPath === path)?.focus(); }, "existing-cancel"));
    if (this.preview) {
      const result = this.preview; const details = el("div"); details.className = "existing-preview"; details.append(el("h3", "Review changes"), el("p", `Current: ${result.currentRelativePath}`), el("p", `Destination: ${result.destinationRelativePath}`));
      for (const [title, values] of [["Metadata", result.metadataPaths], ["Companions", result.companions], ["Collisions", result.collisions]] as const) { details.append(el("h4", title)); details.append(el("p", values.length ? values.join(" Â· ") : "None")); }
      details.append(el("h4", "Requested subtitles"), el("p", this.selectedLanguages.size ? `${[...this.selectedLanguages].join(", ")} Â· adjacent to ${result.destinationRelativePath}; provider-specific subtitle filenames will be selected after lookup.` : "None"));
      if (result.message) details.append(el("p", result.message));
      const apply = this.button("Apply changes", () => void this.apply(), "existing-apply"); apply.disabled = this.working || result.collisions.length > 0 || !!this.operationId; details.append(apply); editor.append(details);
    }
    section.append(editor);
  }
  private invalidate() { this.preview = undefined; const apply = document.getElementById("existing-apply") as HTMLButtonElement | null; if (apply) apply.disabled = true; }
  private async lookup() {
    if (!this.selected || !this.query.trim()) { this.error = "Enter a title to search."; this.draw(); return; }
    if (this.kind === "episode" && (!/^\d+$/.test(this.season) || !/^\d+$/.test(this.episode))) { this.error = "Enter a season and episode number."; this.draw(); return; }
    this.error = ""; this.working = true; this.identity = undefined; this.preview = undefined; this.draw(); const generation = this.generation;
    try { const result = await this.api.previewExistingMedia({ rootId: this.root, relativePath: this.selected.relativePath, writeMetadata: false, languages: [], query: this.query.trim(), kind: this.kind, ...(this.kind === "episode" ? { season: Number(this.season), episode: Number(this.episode) } : {}) }); if (generation === this.generation) this.discovery = result; }
    catch (error) { if (generation === this.generation) this.error = `Lookup failed: ${presentUserError(error, { host: this.snapshot?.target?.mode }).message}`; }
    finally { if (generation === this.generation) { this.working = false; this.draw(); document.getElementById("existing-identity")?.focus(); } }
  }
  private async prepare() {
    if (!this.selected) return; this.error = ""; this.working = true; this.preview = undefined; this.draw(); const generation = this.generation;
    const candidate = this.discovery?.candidates.findIndex(item => item.identity === this.identity) ?? -1;
    try { const result = await this.api.previewExistingMedia({ rootId: this.root, relativePath: this.selected.relativePath, ...(candidate >= 0 && this.discovery ? { discoveryToken: this.discovery.token, candidate } : {}), destinationRelativePath: this.destination, writeMetadata: this.metadata, languages: [...this.selectedLanguages] }); if (generation === this.generation) this.preview = result; }
    catch (error) { if (generation === this.generation) this.error = presentUserError(error, { host: this.snapshot?.target?.mode }).message; }
    finally { if (generation === this.generation) { this.working = false; this.draw(); document.getElementById("existing-apply")?.focus(); } }
  }
  private async apply() {
    if (!this.preview || this.working || this.operationId) return;
    this.operationId = crypto.randomUUID(); this.operationToken = this.preview.token;
    this.operationEpoch = this.snapshot?.engine?.epoch ?? "";
    localStorage.setItem(`existing-media-operation:${this.engine}`, JSON.stringify({ id: this.operationId, token: this.operationToken, epoch: this.operationEpoch }));
    this.preview = undefined; this.receipt = undefined;
    await this.retry();
  }
  private async retry() {
    if (!this.operationId || !this.operationToken || this.working) return;
    this.working = true; this.error = ""; this.receipt = undefined; const generation = this.generation; this.draw();
    try { const receipt = await this.api.applyExistingMedia({ operationId: this.operationId, previewToken: this.operationToken }); if (generation === this.generation) this.receipt = receipt; }
    catch { if (generation === this.generation) this.error = "The result could not be confirmed. Check operation status before retrying."; }
    finally { if (generation === this.generation) { this.working = false; this.draw(); document.getElementById("existing-recover")?.focus(); } }
  }
  private async recover() {
    const generation = this.generation; this.receipt = undefined; this.working = true; this.draw();
    try { const receipt = await this.api.getExistingMediaOperation(this.operationId) ?? undefined; if (generation !== this.generation) return; this.receipt = receipt; this.absentAfterRestart = !receipt && !!this.operationEpoch && !!this.snapshot?.engine?.epoch && this.operationEpoch !== this.snapshot.engine.epoch; this.error = receipt ? "" : this.absentAfterRestart ? "No operation was recorded before the engine restarted. You may discard it and prepare a new preview." : "No receipt found. Reconnect and check again before retrying."; }
    catch { if (generation !== this.generation) return; this.error = "Could not check the operation. Reconnect and try again."; }
    this.working = false; this.draw(); document.getElementById("existing-recover")?.focus();
  }
  private forgetOperation() { localStorage.removeItem(`existing-media-operation:${this.engine}`); this.operationId = ""; this.operationToken = ""; this.operationEpoch = ""; this.absentAfterRestart = false; this.receipt = undefined; this.draw(); }
}
