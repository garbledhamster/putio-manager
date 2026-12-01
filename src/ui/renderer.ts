import { enableTableColumns } from "./table-columns.js";
import type { DownloadJob, RemoteFile, RemoteTransfer, Snapshot, Settings, AutoDownloadRule } from "../shared";
import { icon } from "./icons.js";
import { makeParagraphsCopyable, setCopyableMessage } from "./copy-message.js";
import { canCheckRules, requestRuleCheck } from "./rule-check.js";
import { presentUserError } from "./user-messages.js";
import type { MediaEdit, MediaProviderName } from "../media";
import type { DesktopUpdateStatus, DesktopUpdateError } from "../desktop/update-types";
import { ExistingMediaView } from "./existing-media.js";

type View = "files" | "downloads" | "transfers" | "rules" | "media-manager" | "settings";
type Field = {
  name: string;
  label: string;
  value?: string;
  type?: string;
  required?: boolean;
  options?: [string, string][];
  choices?: [string, string][];
  showWhen?: string;
  hideWhen?: string;
  suggestedBy?: { field: string; values: Record<string, string> };
  details?: Record<string, string>;
  describeValue?: (value: string) => string;
};
const api = window.putio;
const existingMedia = new ExistingMediaView(api);
const $ = <T extends HTMLElement>(id: string): T =>
  document.getElementById(id) as T;
const node = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  return e;
};
const view = $("view"),
  actions = $("actions"),
  navigation = $("navigation"),
  notice = $("notice");
let current: View = "files",
  settingsTab = "connections",
  state: Snapshot | undefined;
let selectedFile: RemoteFile | undefined,
  selectedJob: string | undefined,
  selectedTransfer: string | undefined,
  selectedRule: string | undefined;
let downloadSort: { index: number; direction: "ascending" | "descending" } | undefined;
let transfers: RemoteTransfer[] = [],
  loading = false;
let remoteConfig = { url: "", label: "Remote", hasCredential: false };
let engineGeneration = 0;
const searchInput = $<HTMLInputElement>("global-search");
let searchTimer: number | undefined;
let search: {
  term: string;
  transfers: RemoteTransfer[];
  files: Map<string, { file: RemoteFile; ancestors: string[]; folder: string }>;
  listings: Map<string, RemoteFile[]>;
  pending: boolean;
  errors: string[];
} | undefined;
let buildIdentity: {product: string; version: string; edition: string; build: string} | undefined;
let providerChecks: Partial<Record<"putio" | "tmdb" | "openSubtitles", "checking" | "verified" | "failed">> = {};
let providerCheckRevision = 0;
let providerSavePending = false;
let desktopUpdate: DesktopUpdateStatus | undefined;
let desktopUpdatePending = false;
let desktopIntegration: Awaited<ReturnType<typeof api.getDesktopIntegration>> | undefined;
const children = new Map<string, RemoteFile[]>(),
  expanded = new Set<string>();
const root: RemoteFile = {
  id: "0",
  parentId: "",
  name: "putio files",
  size: 0,
  isFolder: true,
  contentType: "",
};
selectedFile = root;
let movingFile = false;
let draggedFile: RemoteFile | undefined;
const fileDragType = "application/x-putio-file";

function canMoveFile(file: RemoteFile | undefined): file is RemoteFile {
  return !!file && /^[1-9]\d{0,19}$/.test(file.id) &&
    !!state?.hasToken && state.fileMovesSupported === true && !movingFile;
}

function canChooseFolder(file: RemoteFile, folder: RemoteFile) {
  return folder.isFolder && /^(0|[1-9]\d{0,19})$/.test(folder.id) &&
    folder.id !== file.id && folder.id !== file.parentId;
}
function tool(
  id: string,
  label: string,
  image: string,
  handler: () => void,
  disabled = false,
  active = false,
) {
  const b = node("button");
  b.type = "button";
  b.id = id;
  b.dataset.action = id;
  b.className = `tool${active ? " active" : ""}`;
  if (state?.settings.showToolTips !== false) { b.title = id === "nav-rules" ? "Automatically download files from selected put.io folders using saved rules." : label; b.setAttribute("aria-description", b.title); }
  b.setAttribute("aria-label", label);
  b.disabled = disabled;
  const shortLabels: Record<string, string> = {
    "files-refresh": "Refresh", "files-rename": "Rename", "files-create": "New folder", "files-download": "Download", "files-zip": "Download ZIP", "files-delete": "Delete",
    "downloads-edit-media": "Edit media", "transfers-media": label,
    "downloads-pause": state?.paused ? "Resume" : "Pause", "downloads-retry": "Retry", "downloads-cancel": "Cancel", "downloads-cancel-all": "Cancel all", "downloads-open": "Open folder",
    "transfers-refresh": "Refresh", "transfers-add": "Add transfer", "transfers-cancel": "Cancel", "transfers-clear": "Clear transfers", "downloads-clear": "Clear downloads", "rules-add": "Add rule", "files-rule": "Auto download", "rules-edit": "Edit", "rules-remove": "Remove", "rules-check": "Check now",
  };
  b.append(icon(image), node("span", shortLabels[id] ?? label));
  if (id.startsWith("nav-") || id.startsWith("primary-")) {
    if (active) b.setAttribute("aria-current", "page");
  } else if (/delete|cancel-all|rules-remove|transfers-cancel/.test(id)) b.classList.add("destructive");
  b.addEventListener("click", handler);
  return b;
}
function showNotice(message = "", error = false) {
  if (error && message) message = presentUserError(message, { host: state?.target?.mode }).message;
  setCopyableMessage(notice, message);
  notice.className = message ? (error ? "error" : "status") : "";
  notice.setAttribute("role", error ? "alert" : "status");
}
async function run(operation: () => Promise<void>, success?: string) {
  try {
    showNotice("");
    await operation();
    if (success) showNotice(success);
  } catch (e) {
    showNotice(e instanceof Error ? e.message : String(e), true);
  }
}
function accountText(snapshot: Snapshot | undefined) {
  switch (snapshot?.account?.status) {
    case "connected": return "Connected";
    case "checking": return "Checking account";
    case "connecting": return "Connecting account";
    case "error": return "Connection failed";
    default: return "Not connected";
  }
}
function renderTarget() {
  const target = state?.target;
  const engineStatus = $("engine-status");
  const transport = target?.status === "connected" ? "Online" : target?.status === "error" ? "Unavailable" : "Connecting";
  engineStatus.textContent = target ? `Engine: ${target.mode === "local" ? "Local" : "Remote"} · ${transport}` : "Engine: loading";
  engineStatus.title = target ? [engineStatus.textContent, target.mode === "remote" ? target.label : "", target.message ? presentUserError(target.message, { host: target.mode }).message : ""].filter(Boolean).join(" · ") : engineStatus.textContent;
  const engineError = $("engine-error");
  const errorMessage = target?.status === "error" ? presentUserError(target.message || "The selected engine is unavailable.", { host: target.mode }).message : "";
  engineError.hidden = !errorMessage;
  engineError.className = errorMessage ? "error" : "";
  setCopyableMessage(engineError, errorMessage);
  const account = $("account-status");
  account.textContent = `put.io: ${accountText(state)}`;
  account.dataset.state = state?.account?.status ?? "disconnected";
  const detail = document.getElementById("connection-status");
  if (detail) { detail.dataset.state = state?.account?.status ?? "disconnected"; setCopyableMessage(detail, `${accountText(state)}${state?.account?.message ? ` · ${presentUserError(state.account.message, { host: target?.mode }).message}` : ""}${state?.hasToken && state.account?.status !== "connected" ? " · Connection saved" : ""}`); }
  const connect = document.getElementById("settings-connect");
  if (connect) {
    const connected = state?.account?.status === "connected";
    connect.textContent = connected ? "Reconnect with put.io" : "Connect with put.io";
    connect.className = connected ? "secondary" : "button";
  }
}
function renderLibraryCheck() {
  const region = $("library-check");
  const check = (current === "downloads" || current === "files" || current === "rules") &&
    state?.target?.status !== "error" ? state?.libraryCheck : undefined;
  const labels = {
    scanning: "Checking library folders", comparing: "Comparing possible matches",
    "already-downloaded": "Found a verified copy", "kept-existing": "Keeping the existing version",
    "no-match": "No matching library copy found", "needs-review": "Library match needs review",
    unavailable: "Library check incomplete. Check access to the library folders.",
    staging: "Checking a possible upgrade in protected storage", stopped: "Library check stopped",
  };
  const running = check?.phase === "scanning" || check?.phase === "comparing";
  region.dataset.running = String(running);
  const counts = check && [
    `${check.directories} ${check.directories === 1 ? "folder" : "folders"} checked`,
    `${check.files} video ${check.files === 1 ? "file" : "files"} found`,
    `${check.candidates} possible ${check.candidates === 1 ? "match" : "matches"}`,
  ].join(" · ");
  const text = check ? `${labels[check.phase]}${check.directories || check.files || check.candidates ? ` · ${counts}` : ""}` : "";
  if (region.textContent !== text) region.textContent = text;
}
function renderToolbar() {
  navigation.replaceChildren();
  actions.replaceChildren();
  const primary: [View, string, string][] = [
    ["files", "Downloader", "downloads"],
    ["media-manager", "Media Manager", "files"],
    ["settings", "Settings", "settings"],
  ];
  const downloader = ["files", "downloads", "transfers", "rules"].includes(current);
  for (const [id, label, img] of primary) navigation.append(tool(id === "files" ? "primary-files" : `nav-${id}`, label, img, () => {
    current = id; clearSearch(); render();
  }, false, id === "files" ? downloader : current === id));
  const nav: [View, string, string][] = [
    ["files", "Files", "files"],
    ["downloads", "Downloads", "downloads"],
    ["transfers", "Transfers", "transfers"],
    ["rules", "Auto Downloads", "rules"],
  ];
  for (const [id, label, img] of nav) {
    const tab = tool(
        `nav-${id}`,
        label,
        img,
        () => {
          current = id;
          clearSearch();
          render();
          if (id === "transfers") void loadTransfers();
        },
        false,
        current === id,
      );
    tab.hidden = !downloader;
    actions.append(tab);
  }
  const has = !!state?.hasToken,
    file = selectedFile && selectedFile.id !== "0",
    folder = selectedFile?.isFolder;
  if (current === "files") {
    actions.append(
      tool(
        "files-refresh",
        "Refresh files",
        "refresh",
        () => void refreshFiles(),
        !has,
      ),
      tool(
        "files-rename",
        "Rename selected file",
        "rename",
        () => void rename(),
        !has || !file,
      ),
      tool(
        "files-create",
        "Create folder",
        "create",
        () => void createFolder(),
        !has || !folder,
      ),
      tool(
        "files-download",
        "Download selected file",
        "download",
        () => void manualDownload(false),
        !has || !file || !!folder,
      ),
      tool(
        "files-zip",
        "Download selected as ZIP",
        "zip",
        () => void manualDownload(true),
        !has || !file,
      ),
      tool("files-rule", "Create an automatic download rule for the selected folder", "add", () => void addRule(), !has || !folder || !file),
      tool(
        "files-delete",
        "Delete selected file",
        "delete",
        () => void removeFile(),
        !has || !file,
      ),
    );
  }
  if (current === "downloads") {
    const selected = state?.jobs.find(job => job.id === selectedJob);
    if (state?.mediaSupported && selected?.mediaEligible && selected.status === "completed" && selected.verification === "verified")
      actions.append(tool("downloads-edit-media", "Edit media", "rename", () => void editMedia()));
    actions.append(
      tool("downloads-clear", state?.clearListsSupported ? "Clear completed downloads from this list" : "Update the download engine to clear this list", "x-circle", () => void clearDownloadList(), !state?.clearListsSupported || !state.jobs.some(job => ["completed", "skipped"].includes(job.status))),
      tool("downloads-pause", state?.paused ? "Resume downloads and scans" : "Pause downloads and scans", state?.paused ? "play" : "pause", () => void run(() => state?.paused ? api.resume() : api.pause()), state?.target?.status !== "connected"),
      tool("downloads-retry", "Retry selected download", "refresh", () => void run(() => api.retryDownload(selectedJob!), "Retry queued."), !state?.jobs.some(j => j.id === selectedJob && !j.libraryVersion?.canDownload && ["failed", "canceled", "interrupted", "needs-attention", "waiting"].includes(j.status.toLowerCase()))),
    );
    actions.append(
      tool(
        "downloads-cancel",
        "Cancel selected download",
        "cancel",
        () =>
          void run(
            () => api.cancelDownloads([selectedJob!]),
            "Cancellation requested.",
          ),
        !state?.jobs.some((job) => job.id === selectedJob && (job.cleanupPending === true || ["queued", "downloading", "copying", "paused", "waiting", "recovering", "restarting", "finalizing", "cleaning"].includes(job.status.toLowerCase()))),
      ),
      tool(
        "downloads-cancel-all",
        "Cancel all downloads",
        "x-circle",
        () => void run(() => api.cancelDownloads(), "Cancellation requested."),
        !state?.jobs.some((j) =>
          j.cleanupPending === true || ["queued", "downloading", "copying", "paused", "waiting", "recovering", "restarting", "finalizing", "cleaning"].includes(j.status.toLowerCase()),
        ),
      ),
      tool(
        "downloads-open",
        "Open download folder",
        "open",
        () => void run(() => api.openDownloadDirectory()),
        !state?.settings.downloadDirectory,
      ),
    );
  }
  if (current === "transfers" && transfers.some(row => row.id === selectedTransfer && isDeliveredTransfer(row))) {
    const linked = linkedDownload(transfers.find(row => row.id === selectedTransfer));
    const edit = !!linked?.mediaEligible && linked.status === "completed" && linked.verification === "verified";
    actions.append(tool("transfers-media", edit ? "Edit media" : "Open Downloads", edit ? "rename" : "downloads", openTransferDownload));
  }
  if (current === "transfers")
    actions.append(
      tool("transfers-clear", state?.clearListsSupported ? "Clear completed transfers from this list" : "Update the download engine to clear this list", "x-circle", () => void clearTransferList(), !state?.clearListsSupported || !has || !transfers.some(transfer => transfer.status.toUpperCase() === "COMPLETED")),
      tool(
        "transfers-refresh",
        "Refresh transfers",
        "refresh",
        () => void loadTransfers(),
        !has,
      ),
      tool(
        "transfers-add",
        "Add transfer",
        "add",
        () => void addTransfer(),
        !has,
      ),
      tool(
        "transfers-cancel",
        "Cancel selected transfer",
        "cancel",
        () => void cancelTransfer(),
        !has || !selectedTransfer,
      ),
    );
  if (current === "rules")
    actions.append(
      tool(
        "rules-add",
        "Add automatic download rule",
        "add",
        () => void addRule(),
        !has,
      ),
      tool("rules-edit", "Edit selected automatic download rule", "rename", () => void editRule(), !selectedRule),
      tool(
        "rules-remove",
        "Remove selected rule",
        "delete",
        () => void removeRule(),
        !selectedRule,
      ),
      tool(
        "rules-check",
        state?.paused ? "Check rules now (unavailable while paused)" : "Check rules now",
        "check",
        () => requestRuleCheck(!!state?.paused, () => void run(() => api.checkRules(), "Rule check requested.")),
        !canCheckRules(has, state?.rules.length ?? 0, !!state?.paused),
      ),
    );
}
function render() {
  if (view.querySelector(".column-adjusting")) return;
  const active = document.activeElement as HTMLElement | null;
  const inShell = !!active && (view.contains(active) || navigation.contains(active) || actions.contains(active));
  const row = inShell ? active?.closest<HTMLElement>("[data-file-id], [data-job-id], [data-transfer-id], [data-rule-id]") : null;
  const rowKey = row && ["fileId", "jobId", "transferId", "ruleId"].find((key) => row.dataset[key] !== undefined);
  const rowValue = rowKey ? row?.dataset[rowKey] : undefined;
  const activeId = inShell ? active?.id : undefined;
  const expanderFocused = active?.classList.contains("expander");
  const scroll = view.querySelector<HTMLElement>(".table-wrap, .tree");
  const scrollTop = scroll?.scrollTop ?? 0;
  const scrollLeft = scroll?.scrollLeft ?? 0;
  renderTarget();
  renderLibraryCheck();
  renderToolbar();
  if (search) actions.replaceChildren();
  view.replaceChildren();
  if (current !== "media-manager" || search) existingMedia.deactivate();
  if (search) renderSearch();
  else if (!state) view.append(node("p", "Loading settings…"));
  else if (current === "files") renderFiles();
  else if (current === "downloads") renderDownloads();
  else if (current === "transfers") renderTransfers();
  else if (current === "rules") renderRules();
  else if (current === "media-manager") existingMedia.render(view, state, () => { current = "settings"; settingsTab = state?.target?.mode === "remote" ? "remote" : "local"; render(); });
  else renderSettings();
  const table = view.querySelector<HTMLTableElement>("table");
  if (table) {
    enableTableColumns(table, render, table.id === "downloads-table" ? {
      current: downloadSort,
      change: index => {
        const direction = downloadSort?.index === index && downloadSort.direction === "ascending"
          ? "descending" : "ascending";
        downloadSort = { index, direction };
        render();
      },
    } : undefined);
  }
  makeParagraphsCopyable(view);
  const newScroll = view.querySelector<HTMLElement>(".table-wrap, .tree");
  if (newScroll) { newScroll.scrollTop = scrollTop; newScroll.scrollLeft = scrollLeft; }
  let replacement = activeId ? document.getElementById(activeId) : null;
  if (!replacement && rowKey && rowValue !== undefined) {
    const attribute = rowKey.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
    const newRow = view.querySelector<HTMLElement>(`[data-${attribute}="${CSS.escape(rowValue)}"]`);
    replacement = expanderFocused ? newRow?.querySelector<HTMLElement>(".expander") ?? null : newRow;
  }
  if (replacement && !(replacement as HTMLButtonElement).disabled) replacement.focus({ preventScroll: true });
  syncContextMenu();
}
function clearSearch() {
  window.clearTimeout(searchTimer);
  searchInput.value = "";
  search = undefined;
}
searchInput.addEventListener("input", () => {
  window.clearTimeout(searchTimer);
  const term = searchInput.value.trim().toLocaleLowerCase();
  if (!term) { search = undefined; render(); return; }
  const session: NonNullable<typeof search> = {
    term, transfers: [], files: new Map(), listings: new Map(), pending: !!state?.hasToken, errors: [],
  };
  search = session;
  render();
  if (session.pending) searchTimer = window.setTimeout(() => void searchAccount(session), 300);
});
searchInput.addEventListener("keydown", event => {
  if (event.key === "Escape" && search) { event.preventDefault(); clearSearch(); render(); }
});

async function searchAccount(session: NonNullable<typeof search>) {
  const generation = engineGeneration;
  const active = () => search === session && generation === engineGeneration;
  const renderResults = () => { if (active()) render(); };
  const searchTransfers = async () => {
    try { session.transfers = await api.listTransfers(); }
    catch { session.errors.push("The app could not load transfers. Check the put.io connection, then refresh Transfers."); }
    renderResults();
  };
  const searchFiles = async () => {
    const queue = [{ id: "0", ancestors: [] as string[], folder: "put.io files" }];
    const visited = new Set(["0"]);
    for (let index = 0; index < queue.length && active(); index++) {
      const parent = queue[index];
      let files: RemoteFile[];
      try { files = await api.listFiles(parent.id); }
      catch {
        const message = "The app could not search some put.io folders. Check the put.io connection, then repeat the search.";
        if (!session.errors.includes(message)) session.errors.push(message);
        if (index === 0) break;
        continue;
      }
      if (!active()) return;
      session.listings.set(parent.id, files);
      const ancestors = [...parent.ancestors, parent.id];
      let found = false;
      for (const file of files) {
        if (file.name.toLocaleLowerCase().includes(session.term)) {
          session.files.set(file.id, { file, ancestors, folder: parent.folder });
          found = true;
        }
        if (file.isFolder && !visited.has(file.id)) {
          visited.add(file.id);
          queue.push({ id: file.id, ancestors, folder: file.name });
        }
      }
      if (found) renderResults();
    }
  };
  await Promise.all([searchFiles(), searchTransfers()]);
  session.pending = false;
  renderResults();
}

function renderSearch() {
  const session = search!;
  title("Search results");
  const list = node("ul");
  list.className = "search-results";
  const matches = (...values: string[]) => values.some(value => value.toLocaleLowerCase().includes(session.term));
  const add = (destination: View, id: string, name: string, detail: string, select: () => void) => {
    const row = node("li");
    const item = button(name, "search-" + destination + "-" + id, () => {
      clearSearch();
      current = destination;
      select();
      render();
      const row = view.querySelector<HTMLElement>(".selected");
      row?.scrollIntoView({ block: "nearest", inline: "nearest" });
      row?.focus({ preventScroll: true });
    });
    item.append(node("small", detail));
    row.append(item);
    list.append(row);
  };
  for (const job of state?.jobs ?? []) if (matches(job.name, job.destination)) {
    add("downloads", job.id, job.name, "Downloads · " + job.status, () => { selectedJob = job.id; });
  }
  for (const transfer of session.transfers) if (matches(transfer.name)) {
    add("transfers", transfer.id, transfer.name, "Transfers · " + transferStatusText(transfer.status), () => {
      transfers = session.transfers;
      selectedTransfer = transfer.id;
    });
  }
  for (const rule of state?.rules ?? []) if (matches(rule.folderName, rule.downloadDirectory)) {
    add("rules", rule.id, rule.folderName, "Auto Downloads · " + rule.downloadDirectory, () => { selectedRule = rule.id; });
  }
  for (const { file, ancestors, folder } of session.files.values()) {
    add("files", file.id, file.name, "Files · " + folder, () => {
      for (const id of ancestors) { children.set(id, session.listings.get(id)!); expanded.add(id); }
      selectedFile = file;
    });
  }
  if (list.children.length) view.append(list);
  const status = node("p", session.pending ? "Searching put.io folders and transfers…" : list.children.length ? "" : "No matching items.");
  status.className = "hint";
  status.setAttribute("role", "status");
  view.append(status);
  if (session.errors.length) view.append(node("p", session.errors.join(" ")));
}

function title(text: string) {
  view.append(node("h1", text));
}
function empty(parent: HTMLElement, text: string) {
  const p = node("p", text);
  p.className = "empty";
  parent.append(p);
}
function rowSelect(row: HTMLElement, fn: () => void) {
  row.tabIndex = 0;
  row.addEventListener("click", fn);
  row.addEventListener("keydown", (e) => {
    if (e.target === row && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      fn();
    }
  });
}

type MenuAction = { id: string; label: string; image: string };
type MenuGroup = { name: string; image: string; actions: MenuAction[] };
const fileMenu: MenuGroup[] = [
  { name: "Download", image: "download", actions: [{id:"files-download",label:"Download",image:"download"},{id:"files-zip",label:"Download ZIP",image:"zip"}] },
  { name: "Manage", image: "rules", actions: [{id:"files-refresh",label:"Refresh all visible folders",image:"refresh"},{id:"files-rename",label:"Rename...",image:"rename"},{id:"files-move",label:"Move…",image:"folder"},{id:"files-create",label:"New folder...",image:"create"},{id:"files-rule",label:"Auto download...",image:"add"},{id:"files-delete",label:"Delete from put.io...",image:"delete"}] },
];
const downloadMenu: MenuGroup[] = [
  { name:"Recovery",image:"refresh",actions:[{id:"downloads-retry",label:"Retry download",image:"refresh"}] },
  { name:"Manage",image:"rules",actions:[{id:"downloads-edit-media",label:"Edit media",image:"rename"},{id:"downloads-cancel",label:"Cancel download",image:"cancel"}] },
  { name:"Inspect",image:"document",actions:[{id:"downloads-open",label:"Open download folder",image:"open"}] },
];
let contextMenu: HTMLElement | undefined;
let contextOwner: { view: "files" | "downloads"; id: string; more: boolean } | undefined;
function ownerElement() {
  if (!contextOwner) return null;
  const attribute = contextOwner.view === "files" ? "file-id" : "job-id";
  const row = view.querySelector<HTMLElement>(`[data-${attribute}="${CSS.escape(contextOwner.id)}"]`);
  return contextOwner.more ? row?.querySelector<HTMLButtonElement>(".row-more") ?? row : row;
}
function closeContextMenu(restore = false) {
  const owner = ownerElement();
  contextMenu?.remove(); contextMenu = undefined;
  contextOwner = undefined;
  view.querySelectorAll<HTMLButtonElement>(".row-more[aria-expanded=true]").forEach(button => button.setAttribute("aria-expanded", "false"));
  if (restore) owner?.focus({preventScroll:true});
}
function positionMenu(menu: HTMLElement, x: number, y: number) {
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - rect.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - rect.height - 4))}px`;
}
function syncContextMenu() {
  if (!contextMenu || !contextOwner) return;
  const valid = current === contextOwner.view && (contextOwner.view === "files" ? selectedFile?.id === contextOwner.id : selectedJob === contextOwner.id && state?.jobs.some(job => job.id === contextOwner?.id));
  if (!valid || !ownerElement()) { closeContextMenu(); return; }
  if (contextOwner.more) ownerElement()?.setAttribute("aria-expanded", "true");
  contextMenu.querySelectorAll<HTMLButtonElement>("[data-context-action]").forEach(button => {
    if (button.dataset.contextAction === "files-move") {
      button.setAttribute("aria-disabled", String(!canMoveFile(selectedFile)));
      button.title = state?.target?.mode === "remote" && !state.fileMovesSupported
        ? "Update the remote engine to move files." : "";
      return;
    }
    const target = document.getElementById(button.dataset.contextAction!) as HTMLButtonElement | null;
    button.setAttribute("aria-disabled", String(!target || target.disabled));
  });
}
function openContextMenu(kind: "files" | "downloads", id: string, x: number, y: number, more: boolean) {
  closeContextMenu();
  contextOwner = {view:kind,id,more};
  const menu = node("div"); menu.className = "context-menu"; menu.setAttribute("role", "menu"); menu.setAttribute("aria-label", kind === "files" ? "File actions" : "Download actions");
  contextMenu = menu; document.body.append(menu);
  const groups = kind === "files" ? fileMenu : downloadMenu;
  const closeSubmenu = () => {
    menu.querySelector(".context-submenu")?.remove();
    menu.querySelectorAll<HTMLButtonElement>("[data-group]").forEach(button => button.setAttribute("aria-expanded", "false"));
  };
  groups.forEach((group, index) => {
    const button = node("button"); button.type="button"; button.className="context-item"; button.dataset.group=group.name;
    button.setAttribute("role", "menuitem"); button.setAttribute("aria-haspopup", "menu"); button.setAttribute("aria-expanded", "false");
    const submenuId = `context-submenu-${index}`; button.setAttribute("aria-controls", submenuId);
    const label = node("span",group.name); label.className="context-label";
    button.append(icon(group.image),label,icon("chevron-right")); menu.append(button);
    button.addEventListener("click", () => {
      closeSubmenu(); button.setAttribute("aria-expanded", "true");
      const sub = node("div"); sub.id=submenuId; sub.className="context-menu context-submenu"; sub.setAttribute("role", "menu"); sub.setAttribute("aria-label",group.name); menu.append(sub);
      group.actions.forEach(action => {
        const item = node("button"); item.type="button"; item.className="context-item"; item.dataset.contextAction=action.id; item.setAttribute("role","menuitem");
        if(action.id === "files-delete") item.classList.add("danger");
        const text = node("span",action.label); text.className="context-label"; item.append(icon(action.image),text); sub.append(item);
        item.addEventListener("click", () => {
          if (action.id === "files-move") {
            if (!canMoveFile(selectedFile)) return;
            const anchor = item.getBoundingClientRect();
            closeContextMenu(true);
            openMovePicker(selectedFile, anchor.left, anchor.top);
            return;
          }
          const target = document.getElementById(action.id) as HTMLButtonElement | null;
          if (!target || target.disabled) return;
          closeContextMenu(true); target.click();
        });
      });
      syncContextMenu();
      const bounds = button.getBoundingClientRect(), subRect = sub.getBoundingClientRect(), parentRect = menu.getBoundingClientRect();
      if (innerWidth < parentRect.width + subRect.width + 8) {
        const below = parentRect.bottom + subRect.height <= innerHeight - 4;
        positionMenu(sub, parentRect.left, below ? parentRect.bottom : parentRect.top - subRect.height);
      } else positionMenu(sub, bounds.right + subRect.width <= innerWidth - 4 ? bounds.right : bounds.left - subRect.width, bounds.top);
      sub.querySelector<HTMLButtonElement>(".context-item")?.focus();
    });
  });
  menu.addEventListener("keydown", event => {
    const active = document.activeElement as HTMLElement;
    const sub = active.closest<HTMLElement>(".context-submenu");
    const container = sub ?? menu;
    const items = Array.from(container.querySelectorAll<HTMLButtonElement>(sub ? ":scope > .context-item" : ":scope > [data-group]"));
    const index = items.indexOf(active as HTMLButtonElement);
    if (["ArrowDown","ArrowUp","Home","End"].includes(event.key)) {
      event.preventDefault(); const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length; items[next]?.focus();
    } else if (event.key === "ArrowRight" && !sub) { event.preventDefault(); (active as HTMLButtonElement).click(); }
    else if ((event.key === "ArrowLeft" || event.key === "Escape") && sub) { event.preventDefault(); const parent = menu.querySelector<HTMLButtonElement>('[aria-expanded="true"]'); closeSubmenu(); parent?.focus(); }
    else if (event.key === "Escape") { event.preventDefault(); closeContextMenu(true); }
    else if (event.key === "Tab") closeContextMenu(true);
  });
  const width = menu.getBoundingClientRect().width;
  const menuX = innerWidth >= width * 2 + 8 ? Math.min(x, innerWidth - width * 2 - 4) : x;
  positionMenu(menu,menuX,y); syncContextMenu(); menu.querySelector<HTMLButtonElement>("[data-group]")?.focus();
}
function addRowContext(row: HTMLElement, kind: "files" | "downloads", id: string, name: string, select: () => void) {
  const open = (x: number, y: number, more: boolean) => {
    select(); render();
    const attribute = kind === "files" ? "file-id" : "job-id";
    const replacement = view.querySelector<HTMLElement>(`[data-${attribute}="${CSS.escape(id)}"]`);
    if (replacement) openContextMenu(kind,id,x,y,more);
  };
  row.addEventListener("contextmenu", event => { event.preventDefault(); open(event.clientX,event.clientY,false); });
  row.addEventListener("keydown", event => {
    if (event.target === row && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) { event.preventDefault(); const r=row.getBoundingClientRect(); open(r.left,r.bottom,false); }
  });
  const more = node("button", "•••"); more.type="button"; more.className="row-more"; more.setAttribute("aria-label", `More actions for ${name}`); more.setAttribute("aria-haspopup","menu"); more.setAttribute("aria-expanded","false");
  more.addEventListener("click", event => { event.stopPropagation(); const r=more.getBoundingClientRect(); open(r.left,r.bottom,true); });
  if (kind === "files") row.append(more);
  else row.firstElementChild?.prepend(more);
}
document.addEventListener("pointerdown", event => { if (contextMenu && !contextMenu.contains(event.target as Node)) closeContextMenu(); });
window.addEventListener("resize", () => { if (contextMenu) closeContextMenu(); });

function openMovePicker(file: RemoteFile, x: number, y: number) {
  const generation = engineGeneration;
  const picker = node("dialog");
  picker.className = "move-picker";
  picker.setAttribute("aria-labelledby", "move-title");
  const heading = node("h2", "Move to folder");
  heading.id = "move-title";
  const source = node("p", file.name);
  source.className = "move-source";
  source.title = file.name;
  const tree = node("ul");
  tree.className = "move-tree";
  tree.setAttribute("aria-label", "Destination folders");
  const footer = node("footer");
  const cancel = node("button", "Cancel");
  cancel.autofocus = true;
  const confirm = node("button", "Move here");
  confirm.className = "button";
  confirm.disabled = true;
  footer.append(cancel, confirm);
  picker.append(heading, source, tree, footer);

  let destination: RemoteFile | undefined;
  let selectedButton: HTMLButtonElement | undefined;
  function addFolder(list: HTMLUListElement, folder: RemoteFile, depth: number, ancestors: string[]) {
    if (folder.id === file.id || ancestors.includes(folder.id) || !/^(0|[1-9]\d{0,19})$/.test(folder.id)) return;
    const item = node("li");
    const row = node("div");
    row.className = "move-folder-row";
    row.style.paddingLeft = `${Math.min(depth, 8) * 14}px`;
    const expand = node("button");
    expand.className = "expander";
    const label = folder.id === "0" ? "Put.io root" : folder.name;
    const choose = node("button");
    choose.className = "context-item move-folder";
    choose.dataset.moveFolder = folder.id;
    choose.disabled = !canChooseFolder(file, folder);
    choose.setAttribute("aria-pressed", "false");
    const labelText = node("span", label);
    choose.title = choose.disabled ? `${label} (current folder)` : label;
    choose.append(icon("folder"), labelText);
    choose.addEventListener("click", () => {
      selectedButton?.setAttribute("aria-pressed", "false");
      selectedButton = choose;
      choose.setAttribute("aria-pressed", "true");
      destination = folder;
      confirm.disabled = false;
    });
    const branch = node("ul");
    branch.hidden = true;
    let loaded = false;
    let fetching = false;
    async function toggle() {
      branch.hidden = !branch.hidden;
      expand.setAttribute("aria-expanded", String(!branch.hidden));
      expand.setAttribute("aria-label", `${branch.hidden ? "Expand" : "Collapse"} ${label}`);
      expand.replaceChildren(icon(branch.hidden ? "chevron-right" : "chevron-down"));
      if (branch.hidden || loaded || fetching) return;
      const status = node("li", "Loading folders…");
      status.className = "move-branch-status";
      status.setAttribute("role", "status");
      branch.replaceChildren(status);
      fetching = true;
      try {
        const files = await api.listFiles(folder.id);
        if (!picker.open || generation !== engineGeneration) return;
        branch.replaceChildren();
        for (const child of files.filter(item => item.isFolder)) addFolder(branch, child, depth + 1, [...ancestors, folder.id]);
        if (!branch.childElementCount) {
          status.textContent = "No subfolders";
          branch.append(status);
        }
        loaded = true;
      } catch {
        status.textContent = "Couldn’t load folders. Collapse and expand to retry.";
      } finally {
        fetching = false;
      }
    }
    expand.setAttribute("aria-expanded", "false");
    expand.setAttribute("aria-label", `Expand ${label}`);
    expand.append(icon("chevron-right"));
    expand.addEventListener("click", () => void toggle());
    row.append(expand, choose);
    item.append(row, branch);
    list.append(item);
    if (folder.id === "0") void toggle();
  }

  const reposition = () => positionMenu(picker, x, y);
  picker.addEventListener("close", () => {
    window.removeEventListener("resize", reposition);
    picker.remove();
  });
  cancel.addEventListener("click", () => picker.close());
  confirm.addEventListener("click", () => {
    if (!destination) return;
    picker.close();
    if (generation === engineGeneration) void moveFile(file, destination);
  });
  document.body.append(picker);
  picker.showModal();
  addFolder(tree, root, 0, []);
  reposition();
  window.addEventListener("resize", reposition);
}

async function moveFile(file: RemoteFile, folder: RemoteFile) {
  if (!canMoveFile(file) || !canChooseFolder(file, folder)) return;
  const generation = engineGeneration;
  movingFile = true;
  showNotice(`Moving “${file.name}”…`);
  try {
    await api.moveFile(file.id, folder.id);
    if (generation !== engineGeneration) return;
    const source = children.get(file.parentId);
    if (source) children.set(file.parentId, source.filter(item => item.id !== file.id));
    const visibleFolder = view.querySelector(`[data-file-id="${CSS.escape(folder.id)}"]`);
    if (visibleFolder) expanded.add(folder.id);
    const affected = [file.parentId, folder.id].filter(id => children.has(id) || expanded.has(id));
    const refreshed = await Promise.allSettled(affected.map(id => api.listFiles(id)));
    if (generation !== engineGeneration) return;
    refreshed.forEach((result, index) => {
      if (result.status === "fulfilled") children.set(affected[index], result.value);
    });
    if (selectedFile?.id === file.id) {
      selectedFile = visibleFolder
        ? children.get(folder.id)?.find(item => item.id === file.id) ?? folder
        : root;
    }
    if (refreshed.some(result => result.status === "rejected"))
      showNotice("Item moved. Refresh Files to update the folder listing.", true);
    else showNotice(`Moved “${file.name}” to ${folder.id === "0" ? "Put.io root" : folder.name}.`);
  } catch (error) {
    if (generation === engineGeneration) showNotice(error instanceof Error ? error.message : "Couldn’t move the item.", true);
  } finally {
    movingFile = false;
    if (current === "files") render();
  }
}

function addFileDrag(row: HTMLElement, file: RemoteFile, ancestors: string[]) {
  // Keep the source draggable during pending renders. The start handler checks current state.
  row.draggable = /^[1-9]\d{0,19}$/.test(file.id) && state?.fileMovesSupported === true;
  row.addEventListener("dragstart", event => {
    if (!event.dataTransfer || !canMoveFile(file)) { event.preventDefault(); return; }
    draggedFile = file;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(fileDragType, file.id);
    row.classList.add("dragging");
    closeContextMenu();
  });
  row.addEventListener("dragend", () => {
    draggedFile = undefined;
    row.classList.remove("dragging");
    view.querySelector(".drop-target")?.classList.remove("drop-target");
  });
  if (!file.isFolder) return;
  row.addEventListener("dragover", event => {
    if (!event.dataTransfer?.types.includes(fileDragType) || !canMoveFile(draggedFile) ||
      !canChooseFolder(draggedFile, file) || ancestors.includes(draggedFile.id)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    row.classList.add("drop-target");
  });
  row.addEventListener("dragleave", event => {
    if (!(event.relatedTarget instanceof Node) || !row.contains(event.relatedTarget))
      row.classList.remove("drop-target");
  });
  row.addEventListener("drop", event => {
    row.classList.remove("drop-target");
    const source = draggedFile;
    if (!canMoveFile(source) || event.dataTransfer?.getData(fileDragType) !== source.id ||
      !canChooseFolder(source, file) || ancestors.includes(source.id)) return;
    event.preventDefault();
    draggedFile = undefined;
    void moveFile(source, file);
  });
}

function renderFiles() {
  title("Files");
  const panel = node("div");
  panel.className = "panel tree";
  panel.id = "file-tree";
  if (!state?.hasToken) {
    empty(panel, "Connect your put.io account in Settings to browse files.");
    view.append(panel);
    return;
  }
  function draw(file: RemoteFile, depth: number, ancestors: string[]) {
    const line = node("div");
    line.className = `tree-row${selectedFile?.id === file.id ? " selected" : ""}`;
    line.dataset.fileId = file.id;
    line.style.paddingLeft = `${depth * 22 + 6}px`;
    const expand = node(
      "button",
      "",
    );
    expand.className = "expander";
    if (file.isFolder) expand.append(icon(expanded.has(file.id) ? "chevron-down" : "chevron-right"));
    expand.disabled = !file.isFolder;
    expand.setAttribute(
      "aria-label",
      `${expanded.has(file.id) ? "Collapse" : "Expand"} ${file.name}`,
    );
    expand.addEventListener("click", (e) => {
      e.stopPropagation();
      void toggleFolder(file);
    });
    line.append(
      expand,
      icon(file.isFolder ? "folder" : "document"),
      node("span", file.name),
    );
    rowSelect(line, () => {
      selectedFile = file;
      render();
    });
    addRowContext(line, "files", file.id, file.name, () => { selectedFile = file; });
    addFileDrag(line, file, ancestors);
    panel.append(line);
    if (file.isFolder && expanded.has(file.id))
      for (const child of children.get(file.id) || []) draw(child, depth + 1, [...ancestors, file.id]);
  }
  draw(root, 0, []);
  if (loading) panel.append(node("p", "Loading files…"));
  else if (expanded.has("0") && children.get("0")?.length === 0)
    empty(panel, "This folder is empty.");
  view.append(panel);
}
async function toggleFolder(file: RemoteFile) {
  if (expanded.has(file.id)) { expanded.delete(file.id); render(); return; }
  const generation = engineGeneration;
  await run(async () => {
    loading = true; render();
    try {
      const files = await api.listFiles(file.id);
      if (generation !== engineGeneration) return;
      children.set(file.id, files); expanded.add(file.id);
    } finally { if (generation === engineGeneration) { loading = false; render(); } }
  });
}
async function refreshFiles() {
  const generation = engineGeneration;
  await run(async () => {
    loading = true; render();
    try {
      const ids = expanded.size ? [...expanded] : ["0"];
      for (const id of ids) {
        const files = await api.listFiles(id);
        if (generation !== engineGeneration) return;
        children.set(id, files);
      }
      expanded.add("0");
    } finally { if (generation === engineGeneration) { loading = false; render(); } }
  });
}
function table(headers: string[], id: string) {
  const wrap = node("div");
  wrap.className = "panel table-wrap";
  const t = node("table");
  t.id = id;
  const head = node("thead"),
    tr = node("tr");
  for (const h of headers) tr.append(node("th", h));
  head.append(tr);
  const body = node("tbody");
  t.append(head, body);
  wrap.append(t);
  view.append(wrap);
  return body;
}
const size = (n: number) =>
  n >= 1048576
    ? `${(n / 1048576).toFixed(1)} MB`
    : n >= 1024
      ? `${(n / 1024).toFixed(1)} KB`
      : `${n} B`;
function compactDate(value?: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    year: "2-digit",
    month: "2-digit",
    day: "2-digit",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function downloadType(job: DownloadJob) {
  return job.name.match(/\.([^.]+)$/)?.[1].toUpperCase() ?? "File";
}

const downloadCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const downloadSortValues: Array<(job: DownloadJob) => string | number> = [
  job => job.name,
  downloadType,
  job => Date.parse(job.addedAt),
  job => Date.parse(job.completedAt ?? ""),
  job => job.status,
];

function renderDownloads() {
  title("Downloads");
  if (state?.paused) view.append(node("p", "Downloads and automatic scans are paused."));
  if (state?.target?.mode === "remote" && state.target.status === "connected" && !state.mediaSupported)
    view.append(node("p", "Update the Remote server to use Edit media."));
  const body = table(
    ["File", "Type", "Added", "Completed", "Status"],
    "downloads-table",
  );
  const jobs = [...state!.jobs];
  if (downloadSort) {
    const value = downloadSortValues[downloadSort.index];
    const direction = downloadSort.direction === "ascending" ? 1 : -1;
    jobs.sort((a, b) => {
      const left = value(a);
      const right = value(b);
      if (typeof left === "number" && typeof right === "number") {
        if (Number.isNaN(left)) return Number.isNaN(right) ? 0 : 1;
        if (Number.isNaN(right)) return -1;
        return direction * (left - right);
      }
      return direction * downloadCollator.compare(String(left), String(right));
    });
  }
  for (const j of jobs) {
    const tr = node("tr");
    tr.dataset.jobId = j.id;
    if (selectedJob === j.id) tr.className = "selected";
    const fileCell = node("td", j.name);
    fileCell.title = j.name + "\n" + j.destination;
    fileCell.setAttribute("aria-label", `${j.name}; destination ${j.destination}`);
    tr.append(
      fileCell,
      node("td", downloadType(j)),
      node("td", compactDate(j.addedAt)),
      node("td", compactDate(j.completedAt)),
    );
    const status = node("td");
    status.className = "download-status";
    const statusText = j.libraryVersion?.state === "already-downloaded" ? "Already downloaded"
      : j.libraryVersion?.state === "kept-existing" ? "Kept existing version"
      : j.libraryVersion?.state === "needs-review" ? "Needs version review"
      : j.libraryVersion?.state === "upgraded" ? "Library upgraded"
      : j.libraryVersion?.state === "restored" ? "Previous version restored"
      : j.status === "unverified" ? "Downloaded - not verified"
      : j.status === "needs-attention" ? "Needs attention"
      : j.status === "waiting" ? `Waiting${j.retryAt ? ` · Retry at ${compactDate(j.retryAt)}` : ""}`
      : j.status === "copying" ? "Copying"
      : j.status === "paused" && j.deliveryPhase === "copying" ? "Copy paused"
      : j.status === "finalizing" && j.deliveryPhase === "verifying-destination" ? "Verifying destination"
      : j.status === "recovering" ? "Recovering"
      : j.status === "restarting" ? "Restarting"
      : j.status;
    const primary = node("div");
    const context = { host: state?.target?.mode, status: j.status, verification: j.verification, cleanupStatus: j.cleanupStatus, cleanupPending: j.cleanupPending, phase: j.deliveryPhase };
    const message = j.error ? `${statusText}: ${presentUserError(j.error, context).message}` : statusText;
    setCopyableMessage(primary, message);
    status.append(primary);
    if (j.cleanupWarning) { const warning = node("div"); setCopyableMessage(warning, presentUserError(j.cleanupWarning, context).message); status.append(warning); }
    if (j.stagingWarning) { const warning = node("div"); setCopyableMessage(warning, presentUserError(j.stagingWarning, context).message); status.append(warning); }
    appendMediaStatus(status, j);
    appendLibraryVersion(status, j);
    const showingCopy = j.deliveryPhase === "copying" && ["copying", "paused", "needs-attention", "interrupted"].includes(j.status);
    const progress = node("progress");
    progress.max = j.totalBytes || 1;
    progress.value = showingCopy ? (j.deliveryBytesCopied ?? 0) : j.bytesReceived;
    progress.setAttribute("aria-label", `${j.name} progress`);
    const detail = node("div");
    detail.className = "download-progress";
    detail.append(
      progress,
      node("span", `${size(showingCopy ? (j.deliveryBytesCopied ?? 0) : j.bytesReceived)} / ${j.totalKnown === false ? "Unknown" : size(j.totalBytes)}`),
    );
    if (j.status !== "skipped" || j.bytesReceived > 0) status.append(detail, node("div", `Job limit: ${speedText(j.speedLimitBytesPerSecond ?? 0)}`));
    else status.append(node("div", "0 bytes downloaded for this request."));
    tr.append(status);
    rowSelect(tr, () => {
      selectedJob = j.id;
      render();
    });
    addRowContext(tr, "downloads", j.id, j.name, () => { selectedJob = j.id; });
    body.append(tr);
  }
  if (!state!.jobs.length)
    empty(
      body.parentElement!.parentElement!,
      "No downloads yet. Select a file in Files and choose Download.",
    );
}
function appendLibraryVersion(container: HTMLElement, job: DownloadJob) {
  const decision = job.libraryVersion;
  if (!decision) return;
  if (decision.reason) container.append(node("div", decision.reason));
  if (decision.retainedName) container.append(node("div", `Library copy: ${decision.retainedName}`));
  if (decision.cleanup) {
    const date = compactDate(decision.cleanup.dueAt);
    const label = { scheduled: `Put.io removal scheduled for ${date}`, held: "Put.io removal on hold", removed: "Removed from put.io", kept: "Kept on put.io", unknown: "Put.io removal needs verification" }[decision.cleanup.state];
    container.append(node("div", label));
  }
  if (selectedJob !== job.id || !state?.libraryVersionSupported) return;
  const action = (key: "download" | "replace" | "restore" | "keep-cloud", label: string) => {
    const button = node("button", label);
    button.type = "button";
    button.addEventListener("click", event => {
      event.stopPropagation();
      void (async () => {
        if ((key === "replace" || key === "restore") && !await ask(label, [], label)) return;
        await run(() => api.reviewLibraryVersion(job.id, key), key === "keep-cloud" ? "Kept on put.io." : "Version decision saved.");
      })();
    });
    container.append(button);
  };
  if (decision.canDownload) action("download", "Download separately");
  if (decision.canReplace) action("replace", "Use verified upgrade");
  if (decision.canRestore) action("restore", "Restore previous version");
  if (decision.cleanup?.state === "scheduled" || decision.cleanup?.state === "held") action("keep-cloud", "Keep on put.io");
}

const mediaLanguages = [
  ["ar", "Arabic"], ["zh-ca", "Chinese (Cantonese)"], ["zh-cn", "Chinese (simplified)"], ["zh-tw", "Chinese (traditional)"],
  ["cs", "Czech"], ["da", "Danish"], ["nl", "Dutch"], ["en", "English"],
  ["fi", "Finnish"], ["fr", "French"], ["de", "German"], ["el", "Greek"],
  ["he", "Hebrew"], ["hi", "Hindi"], ["hu", "Hungarian"], ["id", "Indonesian"],
  ["it", "Italian"], ["ja", "Japanese"], ["ko", "Korean"], ["no", "Norwegian"],
  ["pl", "Polish"], ["pt-pt", "Portuguese"], ["pt-br", "Portuguese (Brazil)"],
  ["ro", "Romanian"], ["ru", "Russian"], ["es", "Spanish"],
  ["sv", "Swedish"], ["th", "Thai"], ["tr", "Turkish"], ["uk", "Ukrainian"], ["vi", "Vietnamese"],
] as const;
function languageName(code: string): string {
  return mediaLanguages.find(([language]) => language === code)?.[1] ?? code;
}
function splitLanguages(value: string | undefined): string[] {
  return value ? value.split(",") : [];
}
function languageField(saved: string[] = [], showWhen?: string): Field {
  const options: [string, string][] = mediaLanguages.map(([code, label]) => [code, label]);
  for (const code of saved) if (!options.some(([known]) => code === known)) options.push([code, code]);
  return { name: "media-languages", label: "Subtitle languages", value: saved.join(","), choices: options, showWhen };
}
async function editMedia(id = selectedJob) {
  if (!id) return;
  const generation = engineGeneration;
  const job = state?.jobs.find(row => row.id === id);
  if (!state?.mediaSupported || !job?.mediaEligible || job.status !== "completed" || job.verification !== "verified") return;
  const host = state.target?.mode === "remote" ? "Remote server" : "Local computer";
  await run(async () => {
    showNotice("Looking up media…");
    const preview = await api.previewMedia(id);
    if (generation !== engineGeneration) return;
    showNotice();
    const options: [string, string][] = preview.candidates.map(({identity}, index) => [
      String(index),
      [identity.title, identity.year && `(${identity.year})`,
        identity.kind === "episode" && `S${String(identity.season).padStart(2, "0")}E${String(identity.episode).padStart(2, "0")}`,
        identity.episodeTitle].filter(Boolean).join(" "),
    ]);
    options.push(["keep", "Keep the current name"], ["rename", "Enter a destination"]);
    const previousLanguages = Object.keys(job.media?.subtitles ?? {});
    const editableDestination = preview.destinationRoot && preview.currentRelativePath;
    const separator = preview.destinationRoot?.includes("\\") ? "\\" : "/";
    const destinationPrefix = preview.destinationRoot?.replace(/[\\/]+$/, "");
    const previewDestination = (relative: string) => {
      if (!relative) return "";
      const parts = relative.split(/[\\/]/);
      if (parts.some(part => !part || part === "." || part === ".." || /[<>:"|?*]/.test(part)))
        return "Enter a location inside the download root.";
      return `New location: ${destinationPrefix}${separator}${parts.join(separator)}`;
    };
    const fields: Field[] = [
      { name: "media-match", label: "Proposed result", value: preview.recommended === undefined ? "keep" : String(preview.recommended),
        options, details: Object.fromEntries(preview.candidates.map(({path, identity}, index) => [String(index),
          `${editableDestination ? "" : `New location: ${path}\n`}TMDB ${identity.kind === "episode" ? "series" : "movie"} ${identity.tmdbId}`])) },
      editableDestination ? { name: "media-filename", label: "Destination folder and filename (relative to download root)",
        value: preview.recommended === undefined ? preview.currentRelativePath : preview.candidates[preview.recommended].relativePath,
        describeValue: previewDestination,
        hideWhen: "media-match=keep", suggestedBy: { field: "media-match", values: {
          ...Object.fromEntries(preview.candidates.map((candidate, index) => [String(index), candidate.relativePath ?? editableDestination])),
          rename: editableDestination,
        } } } : { name: "media-filename", label: "Filename", value: preview.originalName, showWhen: "media-match=rename" },
    ];
    if (state?.mediaProviders?.subtitles || previousLanguages.length) fields.push(languageField(previousLanguages));
    await ask("Edit media", fields, "Apply", async values => {
      if (generation !== engineGeneration) throw new Error("The selected engine changed. Open Edit media again.");
      const languages = splitLanguages(values["media-languages"]);
      const decision = values["media-match"];
      const typedLocation = values["media-filename"];
      const edit: MediaEdit = decision === "rename"
        ? { mode: "rename", filename: editableDestination ? preview.originalName : typedLocation, ...(editableDestination ? { relativePath: typedLocation } : {}), languages }
        : decision === "keep" ? { mode: "keep", languages } : { mode: "match", candidate: Number(decision), ...(editableDestination ? { relativePath: typedLocation } : {}), languages };
      const result = await api.applyMedia(id, preview.token, edit);
      if (generation !== engineGeneration) return;
      state = await api.getState();
      render();
      showNotice(result.message || (result.status === "ready" ? "Media saved." : "Media updated."));
    }, [`Current file on ${host}: ${preview.currentPath}`, preview.message ?? "",
      state?.mediaProviders?.subtitles ? "" : "Configure OpenSubtitles on the download engine to collect subtitles."].filter(Boolean).join("\n"));
  });
}
function isDeliveredTransfer(transfer: RemoteTransfer): boolean {
  return ["COMPLETED", "SEEDING"].includes(transfer.status.toUpperCase());
}
function linkedDownload(transfer: RemoteTransfer | undefined): DownloadJob | undefined {
  if (!transfer?.fileId || !isDeliveredTransfer(transfer) || !state?.mediaSupported) return;
  const matches = state.jobs.filter(job => job.fileId === transfer.fileId && ((job.status === "completed" && job.verification === "verified" && job.mediaEligible) || job.status === "skipped"));
  return matches.length === 1 ? matches[0] : undefined;
}
function openTransferDownload() {
  const transfer = transfers.find(row => row.id === selectedTransfer);
  if (!transfer || !isDeliveredTransfer(transfer)) return;
  const linked = linkedDownload(transfer);
  selectedJob = linked?.id;
  current = "downloads";
  render();
  if (linked?.mediaEligible && linked.status === "completed" && linked.verification === "verified") void editMedia(linked.id);
  else if (!linked) showNotice("Select the completed video in Downloads to edit its media.");
}
async function retrySubtitles(id: string, language: string) {
  const generation = engineGeneration;
  await run(async () => {
    await api.retryMediaSubtitles(id, [language]);
    if (generation !== engineGeneration) return;
    state = await api.getState();
    render();
  });
}
function appendMediaStatus(cell: HTMLElement, job: DownloadJob) {
  if (!job.media) return;
  const media = node("div");
  media.className = "media-status";
  const message = node("div");
  message.setAttribute("role", "status");
  const status = job.media.status === "pending" ? "Media pending" : job.media.status === "needs-review" ? "Media needs review" : "Media ready";
  setCopyableMessage(message, job.media.message ? `${status} · ${job.media.message}` : status);
  media.append(message);
  for (const [language, result] of Object.entries(job.media.subtitles ?? {})) {
    const line = node("div", `${languageName(language)} subtitles · ${result.saved} saved${result.message ? ` · ${result.message}` : ""}`);
    if (result.status !== "complete" && state?.mediaSupported && job.media.identity) {
      const retry = button(`Retry ${languageName(language)} subtitles`, `media-retry-${job.id}-${language}`, () => {
        retry.disabled = true;
        void retrySubtitles(job.id, language).finally(() => { retry.disabled = false; });
      });
      line.append(retry);
    }
    media.append(line);
  }
  cell.append(media);
}

function transferStatusText(value: string): string {
  const known: Record<string, string> = {
    COMPLETED: "Completed", DOWNLOADING: "Downloading", IN_QUEUE: "Queued", QUEUED: "Queued",
    WAITING: "Waiting", EXTRACTING: "Extracting", SEEDING: "Seeding", RETRYING: "Retrying",
    CHECKING: "Checking", MAGNET_CONVERSION: "Preparing transfer", CONVERTING: "Preparing transfer",
    PAUSED: "Paused", CANCELED: "Canceled", CANCELLED: "Canceled",
    ERROR: "The transfer failed. Check the transfer on put.io before you try again.",
    FAILED: "The transfer failed. Check the transfer on put.io before you try again.",
  };
  return known[value.toUpperCase()] ?? "Status unavailable. Refresh Transfers and check the transfer on put.io.";
}
function renderTransfers() {
  title("Transfers");
  const body = table(
    ["Name", "Size", "Peers", "Uploaded", "Started", "Status"],
    "transfers-table",
  );
  for (const t of transfers) {
    const tr = node("tr");
    tr.dataset.transferId = t.id;
    if (selectedTransfer === t.id) tr.className = "selected";
    for (const s of [
      t.name,
      size(t.size),
      String(t.peers),
      size(t.uploaded),
      t.createdAt,
      transferStatusText(t.status),
    ])
      tr.append(node("td", s));
    rowSelect(tr, () => {
      selectedTransfer = t.id;
      render();
    });
    body.append(tr);
  }
  if (!transfers.length)
    empty(
      body.parentElement!.parentElement!,
      state?.hasToken
        ? "No transfers. Use Add transfer to start one."
        : "Connect your put.io account in Settings to see transfers.",
    );
}
async function loadTransfers() {
  if (!state?.hasToken) return;
  const generation = engineGeneration;
  await run(async () => {
    showNotice("Loading transfers…");
    const result = await api.listTransfers();
    if (generation !== engineGeneration) return;
    transfers = result;
    if (!result.some(transfer => transfer.id === selectedTransfer)) selectedTransfer = undefined;
    render();
    showNotice("");
  });
}
async function clearDownloadList() {
  const generation = engineGeneration;
  await run(async () => {
    await api.clearDownloads();
    const refreshed = await api.getState();
    if (generation !== engineGeneration) return;
    state = refreshed;
    if (!state.jobs.some(job => job.id === selectedJob)) selectedJob = undefined;
    render();
  }, "Download list updated. Items needing attention remain.");
}
async function clearTransferList() {
  const generation = engineGeneration;
  await run(async () => {
    await api.clearTransfers();
    const refreshed = await api.listTransfers();
    if (generation !== engineGeneration) return;
    transfers = refreshed;
    if (!transfers.some(transfer => transfer.id === selectedTransfer)) selectedTransfer = undefined;
    render();
  }, "Completed transfers cleared from the list.");
}
function renderRules() {
  title("Auto Downloads");
  const scan = ["idle", "scanning"].includes(state!.scanStatus) ? state!.scanStatus : presentUserError(state!.scanStatus, { host: state?.target?.mode }).message;
  const status = node("p", `Scan status: ${scan} · Download host time zone: ${state!.timeZone}. Missed runs are skipped while offline or paused. A nonexistent daylight-saving time is skipped; a repeated time runs once at its first occurrence. Intervals restart on resume.`);
  status.id = "scan-status";
  if (state!.paused) status.textContent += " Rule checks are unavailable while the engine is paused; resume it to check rules.";
  view.append(status);
  const body = table(
    [
      "Remote folder",
      "Download directory",
      "Extensions",
      "Minimum size",
      "Keep structure",
      "Schedule / next run",
      "Job speed limit",
    ],
    "rules-table",
  );
  for (const r of state!.rules) {
    const tr = node("tr");
    tr.dataset.ruleId = r.id;
    if (selectedRule === r.id) tr.className = "selected";
    for (const s of [
      r.folderName,
      r.downloadDirectory,
      r.extensions.join(", "),
      size(r.minSizeBytes),
      r.keepFolderStructure ? "Yes" : "No",
      `${scheduleText(r)}${state!.nextRuleRuns?.[r.id] ? ` · ${compactDate(state!.nextRuleRuns[r.id])}` : ""}`,
      r.speedLimitBytesPerSecond === undefined ? `Use global (${speedText(state!.settings.speedLimitBytesPerSecond)})` : speedText(r.speedLimitBytesPerSecond),
    ])
      tr.append(node("td", s));
    rowSelect(tr, () => {
      selectedRule = r.id;
      render();
    });
    body.append(tr);
  }
  if (!state!.rules.length)
    empty(
      body.parentElement!.parentElement!,
      "No rules yet. Select a remote folder in Files, then add a rule.",
    );
}
function inputField(
  parent: HTMLElement,
  label: string,
  id: string,
  type: string,
  value: string | boolean,
) {
  const wrap = node("label");
  wrap.className = type === "checkbox" ? "field inline" : "field";
  const inp = node("input");
  inp.id = id;
  inp.type = type;
  if (typeof value === "boolean") inp.defaultChecked = value;
  else inp.defaultValue = value;
  wrap.append(type === "checkbox" ? inp : node("span", label));
  if (type === "checkbox") wrap.append(node("span", label));
  else wrap.append(inp);
  parent.append(wrap);
  return inp;
}
function isEditedSetting(input: HTMLInputElement | null): boolean {
  if (!input || input.readOnly || input.disabled) return false;
  // The form defaults are the last values received from the engine or desktop.
  return input.type === "checkbox" || input.type === "radio"
    ? input.checked !== input.defaultChecked
    : input.value !== input.defaultValue;
}
function refreshSettings(preserve: (input: HTMLInputElement) => boolean = () => true) {
  const editedInputs = [...view.querySelectorAll<HTMLInputElement>("#settings-content input")].filter(input => isEditedSetting(input) && preserve(input));
  const focusedId = (document.activeElement as HTMLElement | null)?.id;
  render();
  for (const edit of editedInputs) {
    const input = $<HTMLInputElement>(edit.id);
    if (!input || input.readOnly || input.disabled) continue;
    if (input.type === "checkbox" || input.type === "radio") input.checked = edit.checked;
    else input.value = edit.value;
  }
  if (focusedId) document.getElementById(focusedId)?.focus();
}
function button(label: string, id: string, fn: () => void, cls = "secondary") {
  const b = node("button", label);
  b.type = "button";
  b.id = id;
  b.dataset.action = id;
  b.className = cls;
  b.addEventListener("click", fn);
  return b;
}
// IPC data is validated at the display boundary. Copy comes from controlled phase
// and error vocabularies, never helper diagnostics or release metadata.
function safeDesktopUpdateStatus(value: unknown): DesktopUpdateStatus | undefined {
  if (!value || typeof value !== "object") return;
  const item = value as Record<string, unknown>;
  const phases = ["idle", "checking", "current", "available", "downloading", "verifying", "ready", "preparing", "installing", "updated", "cancelled", "failed", "unavailable"];
  const version = (input: unknown): input is string => typeof input === "string" && input.length <= 64 && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(input);
  if (item.schema !== 1 || item.source !== "github" || typeof item.platform !== "string" || !["windows", "macos", "linux", "unsupported"].includes(item.platform) || typeof item.phase !== "string" || !phases.includes(item.phase) || typeof item.capability !== "string" || !["automatic", "unavailable"].includes(item.capability) || !version(item.currentVersion)) return;
  const phase = item.phase as DesktopUpdateStatus["phase"];
  const capability = item.capability as DesktopUpdateStatus["capability"];
  const copy: Record<DesktopUpdateStatus["phase"], [string, string?]> = {
    idle: ["Check GitHub for a newer desktop version.", "Select Check for updates."],
    checking: ["Checking the published GitHub release.", "Wait for the update check to finish."],
    current: ["This desktop version is up to date."],
    available: ["A newer desktop version is available.", capability === "automatic" ? "Select Update and restart when you are ready." : "Install the updating edition from the project's GitHub release page."],
    downloading: ["Downloading the desktop update.", "You can cancel before installation starts."],
    verifying: ["Verifying the downloaded update.", "You can cancel before installation starts."],
    ready: ["The verified update is ready.", "The desktop will restart to install the update."],
    preparing: ["Saving current work before the desktop restarts.", "Wait for the desktop to restart."],
    installing: ["Installing the verified update and restarting the desktop.", "Wait for the desktop to restart."],
    updated: ["The installed desktop version has been verified."],
    cancelled: ["The update operation was cancelled.", "Check for updates when you are ready."],
    failed: ["The app could not finish this update operation.", "Check for updates again. Ask your administrator if the problem continues."],
    unavailable: ["This copy cannot install updates automatically.", "Install the updating edition from the project's GitHub release page."],
  };
  const errors: Record<DesktopUpdateError, [string, string]> = {
    network: ["The app cannot contact the update service.", "Check your internet connection, then check for updates again."],
    "release-invalid": ["The release information did not pass the update checks.", "Try again later. The previous application is still installed."],
    "signature-invalid": ["The update signature could not be verified.", "Do not install this download. Check for updates again later."],
    "download-invalid": ["The downloaded update did not pass verification.", "Check your connection and free space, then try again."],
    "storage-unavailable": ["The app cannot save the update.", "Make space in the application cache, then try again."],
    "permission-required": ["The operating system did not allow this update.", "Use the normal operating-system permission prompt, or ask your administrator for help."],
    "app-busy": ["Another update operation is still running.", "Wait for it to finish, or cancel its download."],
    "shutdown-unconfirmed": ["The app could not safely finish its current work.", "The update was not started. Restart the app after resolving the download warning."],
    "installer-busy": ["Windows Installer is busy with another installation.", "Finish that installation, then try this update again."],
    "installer-cancelled": ["The update installation was cancelled.", "Start the app again and retry when you are ready."],
    "installer-failed": ["The operating system could not finish the installation.", "Start the previous app and retry. Ask your administrator if the problem continues."],
    "restart-required": ["The update needs an operating-system restart to finish.", "Save your other work and restart the computer when you are ready."],
    "unsupported-installation": copy.unavailable as [string, string],
    "update-failed": copy.failed as [string, string],
  };
  const errorCode = phase === "failed" && typeof item.errorCode === "string" && Object.hasOwn(errors, item.errorCode) ? item.errorCode as DesktopUpdateError : undefined;
  const [message, nextAction] = errorCode ? errors[errorCode] : copy[phase];
  return {
    schema: 1, source: "github", platform: item.platform as DesktopUpdateStatus["platform"],
    currentVersion: item.currentVersion, availableVersion: version(item.availableVersion) ? item.availableVersion : undefined,
    capability, phase, message, nextAction, errorCode,
    progressPercent: typeof item.progressPercent === "number" && Number.isFinite(item.progressPercent) ? Math.max(0, Math.min(100, item.progressPercent)) : undefined,
    restartRequired: item.restartRequired === true,
  };
}
function receiveDesktopUpdate(value: unknown) {
  const next = safeDesktopUpdateStatus(value);
  if (!next) return;
  desktopUpdate = next;
  // Status events cannot refresh another settings form or change engine/profile state.
  if (state && current === "settings" && settingsTab === "about" && !search) render();
}
async function requestDesktopUpdate(action: "check" | "install" | "cancel" | "status") {
  if (desktopUpdatePending && action !== "cancel") return;
  desktopUpdatePending = true;
  if (state && current === "settings" && settingsTab === "about" && !search) render();
  try {
    const status = await (action === "check" ? api.checkDesktopUpdate() : action === "install" ? api.installDesktopUpdate() : action === "cancel" ? api.cancelDesktopUpdate() : api.getDesktopUpdateStatus());
    if (!safeDesktopUpdateStatus(status)) throw new Error("Invalid update status");
    receiveDesktopUpdate(status);
  } catch {
    // Updater rejections must not pass raw diagnostics to the general notice area.
    desktopUpdate = safeDesktopUpdateStatus({schema: 1, source: "github", platform: desktopUpdate?.platform ?? "unsupported", currentVersion: desktopUpdate?.currentVersion ?? "0.0.0", capability: desktopUpdate?.capability ?? "unavailable", phase: "failed", errorCode: "update-failed"});
  } finally {
    desktopUpdatePending = false;
    if (state && current === "settings" && settingsTab === "about" && !search) render();
  }
}
function renderDesktopUpdates(content: HTMLElement) {
  content.append(node("h2", "Desktop updates"));
  const scope = node("p", "Updates apply to this desktop app. Remote server software is managed separately.");
  scope.className = "hint"; content.append(scope);
  const status = desktopUpdate;
  const installed = node("p", `Installed version: ${status?.currentVersion ?? "Loading…"}`); installed.id = "updates-installed";
  const available = node("p", `Available version: ${status?.availableVersion ?? (status?.phase === "current" ? "No newer version" : "Not checked")}`); available.id = "updates-available";
  const live = node("div"); live.id = "updates-status"; live.setAttribute("role", "status"); live.setAttribute("aria-live", "polite"); live.setAttribute("aria-atomic", "true");
  const message = node("p", status?.message ?? "Loading desktop update status…"); message.id = "updates-message";
  live.append(message);
  if (status?.nextAction) { const next = node("p", status.nextAction); next.id = "updates-next-action"; live.append(next); }
  content.append(installed, available, live);
  const busy = !!status && ["checking", "downloading", "verifying", "ready", "preparing", "installing"].includes(status.phase);
  if (status && ["downloading", "verifying", "ready", "installing"].includes(status.phase) && status.progressPercent !== undefined) {
    const row = node("div"); row.className = "download-progress";
    const progress = node("progress"); progress.id = "updates-progress"; progress.max = 100; progress.value = status.progressPercent; progress.setAttribute("aria-label", "Desktop update progress");
    row.append(progress, node("span", `${Math.round(status.progressPercent)}%`)); content.append(row);
  }
  const controls = node("div"); controls.className = "field-row";
  const check = button("Check for updates", "updates-check", () => void requestDesktopUpdate("check")); check.disabled = busy || desktopUpdatePending; controls.append(check);
  if (status?.capability === "automatic" && status.availableVersion && ["available", "failed", "cancelled"].includes(status.phase)) {
    const install = button("Update and restart", "updates-install", () => void requestDesktopUpdate("install"), "button"); install.disabled = desktopUpdatePending; controls.append(install);
    content.append(node("p", "Update and restart downloads and verifies the update, saves current work, then restarts this app."));
  }
  if (status && ["downloading", "verifying", "ready"].includes(status.phase)) controls.append(button("Cancel download", "updates-cancel", () => void requestDesktopUpdate("cancel")));
  content.append(controls);
}
function renderMediaSettings(parent: HTMLElement) {
  const details = node("section");
  details.id = "media-provider-settings";
  details.append(node("h2", "Media providers"));
  const getKey = (provider: MediaProviderName, label: string) => button(label, `media-get-key-${provider}`, () => void run(() => api.openMediaProviderPage(provider)));
  if (state?.target?.status !== "connected") {
    details.append(node("p", "This engine is offline. Reconnect it to manage its provider credentials."), getKey("tmdb", "Get TMDB token"), getKey("openSubtitles", "Get OpenSubtitles key"));
    parent.append(details); return;
  }
  if (!state?.mediaSupported) {
    details.append(node("p", "Update the Remote server to use media cleanup."), getKey("tmdb", "Get TMDB token"), getKey("openSubtitles", "Get OpenSubtitles key"));
    parent.append(details);
    return;
  }
  const readiness = state.mediaProviders;
  details.append(providerStatus("tmdb", "TMDB metadata", !!readiness?.metadata));
  details.append(providerStatus("openSubtitles", "OpenSubtitles", !!readiness?.subtitles));
  if (!state.mediaCredentialsEditable) {
    const message = state.target?.mode === "remote"
      ? "Use an SSH tunnel to save keys here, or configure credential files on the Remote server."
      : "Enable secure credential storage to save provider keys.";
    details.append(node("p", message), getKey("tmdb", "Get TMDB token"), getKey("openSubtitles", "Get OpenSubtitles key"));
  } else {
    const fields = node("div"); fields.className = "provider-fields";
    const metadata = node("div"), subtitles = node("div");
    metadata.className = subtitles.className = "provider-field";
    inputField(metadata, "TMDB API Read Access Token", "media-tmdb-token", "password", "");
    metadata.append(getKey("tmdb", "Get TMDB token"), clearProviderButton("tmdb"));
    inputField(subtitles, "OpenSubtitles API key", "media-open-subtitles-key", "password", "");
    subtitles.append(getKey("openSubtitles", "Get OpenSubtitles key"), clearProviderButton("openSubtitles"));
    fields.append(metadata, subtitles);
    details.append(fields);
    const submit = button("Save provider credentials", "media-save-providers", () => {
      const tmdb = $<HTMLInputElement>("media-tmdb-token");
      const subtitle = $<HTMLInputElement>("media-open-subtitles-key");
      const tmdbToken = tmdb.value.trim();
      const openSubtitlesKey = subtitle.value.trim();
      if (!tmdbToken && !openSubtitlesKey) { showNotice("Enter a provider credential.", true); return; }
      if (providerSavePending) return;
      const generation = engineGeneration;
      providerSavePending = true; providerChecks = {}; providerCheckRevision++;
      refreshSettings();
      void run(async () => {
        const next = await api.saveMediaProviders({ ...(tmdbToken ? { tmdbToken } : {}), ...(openSubtitlesKey ? { openSubtitlesKey } : {}) });
        if (generation !== engineGeneration) return;
        tmdb.value = ""; subtitle.value = "";
        state = next; render();
      }, "Media credentials saved.").finally(() => {
        providerSavePending = false;
        if (current === "settings" && settingsTab === "connections") refreshSettings();
      });
    });
    submit.disabled = providerSavePending;
    details.append(node("p", "Leave a field blank to keep its saved credential."), submit);
  }
  const credits = node("div"); credits.className = "provider-credits"; credits.setAttribute("aria-label", "Provider credits");
  const logo = node("img"); logo.src = "./assets/tmdb-logo.svg"; logo.alt = "The Movie Database";
  credits.append(logo, node("p", "This product uses the TMDB API but is not endorsed or certified by TMDB."));
  details.append(credits);
  parent.append(details);
}

function clearProviderButton(provider: "tmdb" | "openSubtitles"): HTMLButtonElement {
  const b = button("Clear saved credential", `provider-clear-${provider}`, () => {
    const generation = engineGeneration;
    b.disabled = true;
    void run(async () => {
      const next = await api.saveMediaProviders(provider === "tmdb" ? {tmdbToken: ""} : {openSubtitlesKey: ""});
      if (generation !== engineGeneration) return;
      state = next; providerCheckRevision++; delete providerChecks[provider]; refreshSettings();
      const stillActive = provider === "tmdb" ? next.mediaProviders?.metadata : next.mediaProviders?.subtitles;
      showNotice(stillActive ? "Saved credential cleared. An engine-configured credential is still active." : "Saved credential cleared.");
    }).finally(() => { b.disabled = false; });
  });
  b.disabled = providerSavePending;
  return b;
}
function providerStatus(provider: "putio" | "tmdb" | "openSubtitles", label: string, saved: boolean): HTMLElement {
  const row = node("div"); row.className = "provider-status";
  const status = providerChecks[provider];
  const text = status === "checking" ? "Checking…" : status === "verified" ? "Live verified" : status === "failed" ? "Check failed" : saved ? "Saved" : "Setup needed";
  const message = node("p", `${label} · ${text}`); message.setAttribute("role", "status"); row.append(message);
  const check = button(status === "failed" ? "Retry check" : "Check connection", `provider-check-${provider}`, () => {
    const generation = engineGeneration, revision = providerCheckRevision;
    providerChecks[provider] = "checking"; refreshSettings();
    void api.verifyMediaProvider(provider).then(result => {
      if (generation !== engineGeneration || revision !== providerCheckRevision) return;
      providerChecks[provider] = result.verified ? "verified" : "failed";
      if (current === "settings" && settingsTab === "connections") refreshSettings();
    }).catch(() => {
      if (generation !== engineGeneration || revision !== providerCheckRevision) return;
      providerChecks[provider] = "failed";
      if (current === "settings" && settingsTab === "connections") refreshSettings();
    });
  });
  check.disabled = providerSavePending || !saved || status === "checking" || state?.target?.status !== "connected" || !state?.providerVerificationSupported;
  if (!state?.providerVerificationSupported) check.title = "Update the engine to check connections.";
  row.append(check); return row;
}
async function selectSettingsEngine(mode: "local" | "remote") {
  await run(async () => {
    const generation = ++engineGeneration;
    providerChecks = {}; children.clear(); expanded.clear(); selectedFile = root; selectedJob = undefined; selectedRule = undefined; selectedTransfer = undefined; transfers = []; loading = false;
    const next = await api.selectEngine(mode);
    if (generation !== engineGeneration) return;
    state = next;
    if (current === "settings" && settingsTab === "remote") refreshSettings(input => input.id.startsWith("remote-"));
    else render();
  });
}
function renderSettings() {
  title("Settings");
  const layout = node("div");
  layout.className = "settings-layout";
  const nav = node("div");
  nav.className = "subnav";
  for (const [id, label] of [
    ["connections", "Connections"], ["local", "Local Engine"], ["remote", "Remote Engine"],
    ["desktop", "Desktop"], ["about", "About"],
  ]) {
    const b = button(label, `settings-tab-${id}`, () => {
      settingsTab = id;
      if ((id === "local" || id === "remote") && state?.target?.mode !== id) {
        render();
        void selectSettingsEngine(id as "local" | "remote");
      } else render();
    });
    if (settingsTab === id) { b.className = "active"; b.setAttribute("aria-current", "page"); }
    nav.append(b);
  }
  const content = node("div");
  content.className = "settings-content";
  content.id = "settings-content";
  const s = state!.settings;
  if (settingsTab === "connections") {
    const targetLabel = node("label");
    targetLabel.className = "field engine-field";
    targetLabel.append(node("span", "Engine"));
    const engineSelect = node("select"); engineSelect.id = "settings-engine";
    for (const [value, label] of [["local", "Local Engine"], ["remote", "Remote Engine"]]) {
      const option = node("option", label); option.value = value; option.selected = state!.target?.mode === value; engineSelect.append(option);
    }
    engineSelect.addEventListener("change", () => void run(async () => {
      const generation = ++engineGeneration;
      providerChecks = {}; children.clear(); expanded.clear(); selectedFile = root; selectedJob = undefined; selectedRule = undefined; selectedTransfer = undefined; transfers = []; loading = false;
      const next = await api.selectEngine(engineSelect.value as "local" | "remote");
      if (generation !== engineGeneration) return;
      state = next; render();
    }));
    targetLabel.append(engineSelect); content.append(targetLabel);
    const status = node("p");
    status.id = "connection-status";
    status.className = "connection-status";
    status.dataset.state = state!.account?.status ?? "disconnected";
    status.textContent = `${accountText(state)}${state!.account?.message ? ` · ${presentUserError(state!.account.message, { host: state?.target?.mode }).message}` : ""}${state!.hasToken && state!.account?.status !== "connected" ? " · Connection saved" : ""}`;
    content.append(status, providerStatus("putio", "put.io", !!state!.hasToken));
    const storage = node("p", state!.secureStorageAvailable ? (state!.hasToken ? "Account connection is saved on this engine." : "Connect once to keep this engine signed in.") : (state!.hasToken ? "Account connection lasts until this engine stops." : "Connections last until this engine stops."));
    storage.className = "hint";
    content.append(storage);
    content.append(button(state!.account?.status === "connected" ? "Reconnect with put.io" : "Connect with put.io", "settings-connect", () => {
      void run(async () => {
        showNotice("Approve the connection in your browser. Waiting for put.io…");
        state = await api.connectAccount();
        children.clear();
        render();
      }, "Account connected.");
    }, state!.account?.status === "connected" ? "secondary" : "button"));
    if (state!.target?.mode !== "remote") {
      const advanced = node("details");
      advanced.id = "advanced-token";
      advanced.className = "disclosure";
      advanced.append(node("summary", "Advanced: manual token"));
      inputField(advanced, "New token (leave blank to keep current token)", "settings-token", "password", "");
      advanced.append(button("Get a token", "settings-token-page", () => void run(() => api.openTokenPage())), button("Save token", "settings-save", () => void saveSettings(), "button"));
      content.append(advanced);
    }
  }
  if (settingsTab === "connections") renderMediaSettings(content);
  if (settingsTab === "remote") {
    content.append(node("h2", "Remote Engine connection"));
    const remoteFields = node("details");
    remoteFields.id = "remote-details";
    remoteFields.className = "disclosure";
    remoteFields.append(node("summary", "Remote connection details"));
    const remoteHint = node("p", "Use a VPN, TLS, or SSH tunnel for the server connection.");
    remoteHint.className = "hint";
    remoteFields.append(remoteHint);
    inputField(remoteFields, "Server address", "remote-url", "url", remoteConfig.url);
    inputField(remoteFields, "Connection name (optional)", "remote-label", "text", remoteConfig.label);
    inputField(remoteFields, remoteConfig.hasCredential ? "Client credential (leave blank to keep saved credential)" : "Client credential", "remote-token", "password", "");
    remoteFields.append(button("Save remote connection", "remote-save", () => void run(async () => {
      const generation = ++engineGeneration; children.clear(); expanded.clear(); selectedFile = root; transfers = []; loading = false;
      const config = await api.configureRemote({ url: ($("remote-url") as HTMLInputElement).value.trim(), label: ($("remote-label") as HTMLInputElement).value.trim(), token: ($("remote-token") as HTMLInputElement).value });
      if (generation !== engineGeneration) return;
      const next = await api.getState();
      if (generation !== engineGeneration) return;
      remoteConfig = config; state = next; render();
    }, "Remote connection saved.")));
    remoteFields.open = true; content.append(remoteFields);
  }
  if (settingsTab === "local" || settingsTab === "remote") {
    content.append(node("h2", settingsTab === "local" ? "Local Engine" : "Remote Engine"));
    if (state!.target?.mode !== settingsTab || state!.target?.status !== "connected") {
      content.append(node("p", "This engine is offline. Reconnect it to load its download settings."));
      layout.append(nav, content); view.append(layout); return;
    }
    content.append(node("p", "Saving these settings changes this engine’s Downloader defaults. Individual rules can override retention, speed and destination."));
    content.append(node("p", "Naming and subtitle languages are chosen per rule. New rules start with media cleanup and folder structure off."));
    content.append(button("Open Auto Downloads rules", "settings-open-rules", () => { current = "rules"; render(); }));
    const row = node("div");
    row.className = "field-row";
    inputField(
      row,
      state!.target?.mode === "remote" ? "Remote server download directory" : "Download directory",
      "settings-directory",
      "text",
      s.downloadDirectory,
    );
    if (state!.target?.mode !== "remote") row.append(
      button(
        "Browse",
        "settings-browse",
        () =>
          void run(async () => {
            const d = await api.chooseDirectory();
            if (d) ($("settings-directory") as HTMLInputElement).value = d;
          }),
      ),
    );
    if (state!.target?.mode === "remote") {
      (row.querySelector("input") as HTMLInputElement).readOnly = true;
      const rootLabel = node("label"); rootLabel.className = "field"; rootLabel.append(node("span", "Download root"));
      const roots = node("select"); roots.id = "settings-root";
      for (const root of state!.roots ?? []) { const option = node("option", root.label); option.value = root.id; roots.append(option); }
      rootLabel.append(roots);
      row.append(rootLabel, button("Use root", "settings-use-root", () => void run(async () => { state = await api.selectDownloadRoot(roots.value); render(); }, "Remote destination saved.")));
      if (!state!.roots?.length) row.append(node("p", "No remote download roots are configured."));
    }
    content.append(row);
    if (typeof s.stageDownloads === "boolean" && typeof s.stagingDirectory === "string" && typeof s.stagingMaxBytes === "number" && typeof s.stagingMinimumFreeBytes === "number") {
      inputField(content, "Use temporary storage before copying to the download folder", "settings-stage-downloads", "checkbox", s.stageDownloads);
      const stageRow = node("div"); stageRow.className = "field-row";
      const stagePath = inputField(stageRow, "Temporary folder on the download host", "settings-staging-directory", "text", s.stagingDirectory);
      if (state!.target?.mode === "remote") stagePath.readOnly = true;
      else stageRow.append(button("Browse", "settings-staging-browse", () => void run(async () => { const d = await api.chooseDirectory(); if (d) stagePath.value = d; })));
      content.append(stageRow);
      const stageBudget = inputField(content, "Staging budget (GiB)", "settings-staging-budget", "number", String(s.stagingMaxBytes / 1024 ** 3)); stageBudget.min = "0"; stageBudget.step = "any";
      const stageReserve = inputField(content, "Free-space reserve (GiB)", "settings-staging-reserve", "number", String(s.stagingMinimumFreeBytes / 1024 ** 3)); stageReserve.min = "0"; stageReserve.step = "any";
      const help = node("p", state?.target?.mode === "remote" ? "Downloads and temporary storage use the download server. This computer only controls the server. Applies to new downloads." : "Downloads and temporary storage use this computer. Open Remote Engine to use a download server."); help.className = "hint"; content.append(help);
      if (state!.stagingNotice) { const notice = node("p", presentUserError(state!.stagingNotice, { host: state?.target?.mode }).message); notice.className = "hint"; content.append(notice); }
    }
    const parallel = inputField(
      content,
      "Parallel downloads",
      "settings-parallel",
      "number",
      String(s.parallelDownloads),
    );
    parallel.min = "1";
    const interval = inputField(
      content,
      "Auto-download interval (seconds)",
      "settings-interval",
      "number",
      String(s.autoDownloadInterval),
    );
    interval.min = "1";
    const deletion = node("fieldset"); deletion.className = "choice-group";
    deletion.append(node("legend", "After a successful download"));
    for (const [value, label] of [["true", "Delete files from Put.io"], ["false", "Don't delete files from Put.io"]]) {
      const wrap = node("label"); wrap.className = "field inline";
      const radio = node("input"); radio.type = "radio"; radio.name = "settings-delete"; radio.value = value;
      radio.id = value === "true" ? "settings-delete-after" : "settings-keep-after"; radio.defaultChecked = String(s.deleteAfterDownload) === value;
      wrap.append(radio, node("span", label)); deletion.append(wrap);
    }
    content.append(deletion);
    inputField(content, "Delete source folders when only excluded files remain", "settings-delete-folders", "checkbox", s.deleteSourceFolders);
    const folderHelp = node("p", "Requires successful source-file deletion. Also deletes excluded files inside those folders. Watched folders are kept. For manual downloads, the source parent and its remaining files may be deleted."); folderHelp.className = "hint"; content.append(folderHelp);
    const speed = inputField(content, "Engine-wide download speed limit (KB/s; 0 = unlimited)", "settings-speed", "number", String((s.speedLimitBytesPerSecond ?? 0) / 1024)); speed.min = "0"; speed.step = "any";
    content.append(node("p", "Deletion defaults and inherited job limits are saved for new jobs. The current engine-wide speed limit also applies across concurrent downloads."));

  }
  if (settingsTab === "desktop") {
    inputField(
      content,
      "Show tooltips",
      "settings-tooltips",
      "checkbox",
      s.showToolTips,
    );
    if (desktopIntegration && !desktopIntegration.startupSupported) content.append(node("p", "Automatic desktop startup is not supported on this platform."));
    const startup = inputField(
      content,
      "Start application automatically",
      "settings-autostart",
      "checkbox",
      desktopIntegration?.startupEnabled ?? s.autoStartApplication,
    );
    startup.disabled = desktopIntegration?.startupSupported === false;
    if (desktopIntegration) {
      content.append(node("p", `Magnet links: ${desktopIntegration.magnetSupported ? (desktopIntegration.magnetRegistered ? "Registered" : "Not registered") : "Unsupported"}`));
      if (desktopIntegration.magnetSupported) content.append(button(desktopIntegration.magnetRegistered ? "Unregister magnet links" : "Register magnet links", "settings-magnet", () => void run(async () => {
        desktopIntegration = await api.setMagnetRegistration(!desktopIntegration!.magnetRegistered); render();
      }, "Magnet registration updated.")));
    }
  }
  if (settingsTab === "about") {
    content.append(node("h2", "About"));
    const identity = node("p", buildIdentity ? `${buildIdentity.product} · ${buildIdentity.version} · ${buildIdentity.edition} · ${buildIdentity.build}` : "Loading build identity…");
    identity.id = "build-identity"; content.append(identity);
    renderDesktopUpdates(content);
  }
  if (settingsTab === "local" || settingsTab === "remote" || settingsTab === "desktop") content.append(
    button(
      "Save settings",
      "settings-save",
      () => void saveSettings(),
      "button",
    ),
  );
  layout.append(nav, content);
  view.append(layout);
}
async function saveSettings() {
  const patch: Partial<Settings> & { token?: string } = {};
  const field = (id: string) => $<HTMLInputElement>(`settings-${id}`);
  const edited = (id: string) => isEditedSetting(field(id));
  if (settingsTab === "connections") {
    const token = field("token")?.value.trim();
    if (token) patch.token = token;
  } else if (settingsTab === "local" || settingsTab === "remote") {
    if (edited("directory")) patch.downloadDirectory = field("directory").value;
    if (edited("stage-downloads")) patch.stageDownloads = field("stage-downloads").checked;
    if (edited("staging-directory")) patch.stagingDirectory = field("staging-directory").value;
    if (edited("staging-budget")) patch.stagingMaxBytes = Math.round(Number(field("staging-budget").value) * 1024 ** 3);
    if (edited("staging-reserve")) patch.stagingMinimumFreeBytes = Math.round(Number(field("staging-reserve").value) * 1024 ** 3);
    if (edited("parallel")) patch.parallelDownloads = Number(field("parallel").value);
    if (edited("interval")) patch.autoDownloadInterval = Number(field("interval").value);
    if (edited("delete-after")) patch.deleteAfterDownload = field("delete-after").checked;
    if (edited("delete-folders")) patch.deleteSourceFolders = field("delete-folders").checked;
    if (edited("speed")) patch.speedLimitBytesPerSecond = Math.round(Number(field("speed").value) * 1024);
  } else {
    if (edited("tooltips")) patch.showToolTips = field("tooltips").checked;
    if (edited("autostart")) patch.autoStartApplication = field("autostart").checked;
  }
  await run(async () => {
    const generation = engineGeneration;
    const next = await api.saveSettings(patch);
    if (generation !== engineGeneration) return;
    state = next;
    if (patch.autoStartApplication !== undefined) desktopIntegration = await api.getDesktopIntegration();
    render();
  }, "Settings saved.");
}
function ask(
  titleText: string,
  fields: Field[],
  submitLabel = "OK",
  validate?: (values: Record<string, string>) => Promise<void>,
  description?: string,
): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    const dialog = $<HTMLDialogElement>("dialog"),
      form = $<HTMLFormElement>("dialog-form"),
      container = $("dialog-fields");
    $("dialog-title").textContent = titleText;
    $("dialog-submit").textContent = submitLabel;
    setCopyableMessage($("dialog-error"), "");
    container.replaceChildren();
    if (description) {
      const hint = node("p", description); hint.className = "hint media-dialog-details"; container.append(hint);
    }
    const widgets = new Map<string, {
      element: HTMLElement;
      value: () => string;
      input: HTMLElement;
    }>();
    const detailViews = new Map<string, HTMLElement>();
    for (const f of fields) {
      if (f.choices) {
        const details = node("details"); details.className = "disclosure";
        const summary = node("summary");
        const group = node("fieldset"); group.className = "media-languages";
        group.append(node("legend", f.label));
        const selected = new Set(splitLanguages(f.value));
        const choices = f.choices.map(([value, label]) => {
          const checkbox = inputField(group, label, `dialog-${f.name}-${value}`, "checkbox", selected.has(value));
          checkbox.value = value;
          return checkbox;
        });
        const value = () => choices.filter(input => input.checked).map(input => input.value).join(",");
        const update = () => {
          const count = splitLanguages(value()).length;
          summary.textContent = `${f.label} · ${count} selected`;
          for (const input of choices) input.disabled = count >= 10 && !input.checked;
        };
        group.addEventListener("change", update);
        update();
        details.append(summary, group); container.append(details);
        widgets.set(f.name, { element: details, value, input: summary });
        continue;
      }
      let input: HTMLInputElement | HTMLSelectElement;
      if (f.options) {
        const label = node("label"); label.className = "field"; label.append(node("span", f.label));
        const select = node("select"); select.id = `dialog-${f.name}`;
        for (const [value, text] of f.options) { const option = node("option", text); option.value = value; option.selected = value === f.value; select.append(option); }
        label.append(select); container.append(label); input = select;
      } else {
        input = inputField(container, f.label, `dialog-${f.name}`, f.type || "text", f.type === "checkbox" ? f.value === "true" : f.value || "");
      }
      input.name = f.name;
      input.required = !!f.required;
      if (input instanceof HTMLInputElement && f.type === "number") { input.min = "0"; input.step = "any"; }
      widgets.set(f.name, { element: input.closest(".field") ?? input, value: () =>
        input instanceof HTMLInputElement && input.type === "checkbox" ? String(input.checked) : input.value.trim(),
        input });
      if (f.details || f.describeValue) {
        const detail = node("p"); detail.className = "hint media-dialog-details";
        detail.id = `dialog-${f.name}-detail`;
        if (f.details) detail.setAttribute("aria-live", "polite");
        input.setAttribute("aria-describedby", detail.id);
        container.append(detail); detailViews.set(f.name, detail);
      }
    }
    const refreshFields = () => {
      for (const f of fields) {
        const widget = widgets.get(f.name)!;
        if (f.showWhen) {
          const [name, expected] = f.showWhen.split("=");
          widget.element.hidden = widgets.get(name)?.value() !== expected;
        }
        if (f.hideWhen) {
          const [name, expected] = f.hideWhen.split("=");
          widget.element.hidden = widgets.get(name)?.value() === expected;
        }
        const detail = detailViews.get(f.name);
        if (detail) {
          const value = !widget.element.hidden && (f.describeValue?.(widget.value()) ?? f.details?.[widget.value()]);
          detail.textContent = value || "";
          detail.hidden = !value;
        }
      }
    };
    container.onchange = refreshFields;
    container.oninput = fields.some(field => field.describeValue) ? refreshFields : null;
    for (const f of fields) if (f.suggestedBy) {
      const source = widgets.get(f.suggestedBy.field)?.input;
      const target = widgets.get(f.name)?.input;
      source?.addEventListener("change", () => {
        if (target instanceof HTMLInputElement && source instanceof HTMLSelectElement) {
          const value = f.suggestedBy?.values[source.value];
          if (value !== undefined) target.value = value;
        }
      });
    }
    refreshFields();
    if (fields.some(field => field.name === "deletion")) {
      const preview = node("p"); preview.id = "dialog-effective"; preview.className = "hint";
      const updatePreview = () => {
        const deletion = $<HTMLSelectElement>("dialog-deletion").value;
        const speed = $<HTMLInputElement>("dialog-speed").value;
        const folderChoice = $<HTMLSelectElement>("dialog-folders").value;
        const deletes = deletion === "inherit" ? state!.settings.deleteAfterDownload : deletion === "true";
        const folders = folderChoice === "inherit" ? state!.settings.deleteSourceFolders : folderChoice === "true";
        const cap = state!.settings.speedLimitBytesPerSecond ?? 0;
        const jobCap = speed === "" ? cap : Number(speed) * 1024;
        const source = speed === "" ? "inherited from global" : "explicit override";
        const folderEffect = !deletes ? "folder cleanup skipped because source files are kept" : folders ? "folder cleanup enabled after successful source-file deletion, including excluded files" : "folder cleanup off";
        setCopyableMessage(preview, `Effective: ${deletes ? "delete" : "keep"} source after successful download; ${folderEffect}; job limit ${speedText(jobCap)} (${source}); engine-wide aggregate limit ${speedText(cap)}. The job limit is saved when queued; the engine-wide limit also applies.`);
      };
      $<HTMLSelectElement>("dialog-deletion").addEventListener("change", updatePreview);
      $<HTMLSelectElement>("dialog-folders").addEventListener("change", updatePreview);
      $<HTMLInputElement>("dialog-speed").addEventListener("input", updatePreview);
      updatePreview(); container.append(preview);
    }
    const cancel = $<HTMLButtonElement>("dialog-cancel");
    const submit = $<HTMLButtonElement>("dialog-submit");
    let validating = false;
    const finish = (result: Record<string, string> | null) => {
      form.onsubmit = null;
      cancel.onclick = null;
      dialog.oncancel = null;
      container.onchange = null;
      dialog.close();
      resolve(result);
    };
    cancel.onclick = () => finish(null);
    dialog.oncancel = (e) => {
      e.preventDefault();
      if (!validating) finish(null);
    };
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (validating) return;
      const values: Record<string, string> = {};
      for (const f of fields) {
        const widget = widgets.get(f.name)!;
        values[f.name] = widget.element.hidden ? "" : widget.value();
        if (f.required && !widget.element.hidden && !values[f.name]) {
          setCopyableMessage($("dialog-error"), `${f.label} is required.`);
          widget.input.focus();
          return;
        }
      }
      validating = true;
      submit.disabled = true; cancel.disabled = true;
      try { if (validate) await validate(values); finish(values); }
      catch (error) { setCopyableMessage($("dialog-error"), presentUserError(error, { host: state?.target?.mode }).message); }
      finally { validating = false; submit.disabled = false; cancel.disabled = false; }
    };
    dialog.showModal();
  });
}
async function rename() {
  if (!selectedFile) return;
  const f = selectedFile;
  const result = await ask(
    "Rename",
    [{ name: "name", label: "Name", value: f.name, required: true }],
    "Rename",
  );
  if (result && result.name !== f.name)
    await run(async () => {
      await api.renameFile(f.id, result.name);
      selectedFile = { ...f, name: result.name };
      await refreshFiles();
    }, "Renamed.");
}
async function createFolder() {
  const parent = selectedFile;
  if (!parent?.isFolder) return;
  const result = await ask(
    `Create folder in ${parent.name}`,
    [{ name: "name", label: "Folder name", required: true }],
    "Create",
  );
  if (result)
    await run(async () => {
      await api.createFolder(parent.id, result.name);
      expanded.add(parent.id);
      children.set(parent.id, await api.listFiles(parent.id));
      render();
    }, "Folder created.");
}
async function removeFile() {
  const f = selectedFile;
  if (!f || f.id === "0") return;
  const result = await ask(`Delete “${f.name}”?`, [], "Delete");
  if (result)
    await run(async () => {
      await api.deleteFile(f.id);
      selectedFile = root;
      await refreshFiles();
    }, "Deleted.");
}
async function addTransfer() {
  const folder = selectedFile?.isFolder ? selectedFile : root;
  const result = await ask(
    `Add transfer to ${folder.name}`,
    [{ name: "url", label: "Magnet or transfer URL", required: true }],
    "Add",
  );
  if (result)
    await run(async () => {
      await api.addTransfer(result.url, folder.id);
      await loadTransfers();
    }, "Transfer added.");
}
async function cancelTransfer() {
  const id = selectedTransfer;
  if (!id) return;
  const result = await ask("Cancel selected transfer?", [], "Cancel transfer");
  if (result)
    await run(async () => {
      await api.cancelTransfer(id);
      await loadTransfers();
    }, "Transfer canceled.");
}
function scheduleText(rule: AutoDownloadRule): string {
  const schedule = rule.schedule;
  if (!schedule) return "Global interval";
  if (schedule.kind === "interval") return `Every ${schedule.seconds} seconds`;
  if (schedule.kind === "daily") return `Daily ${schedule.time}`;
  return `Weekly ${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][schedule.day]} ${schedule.time}`;
}
function speedText(bytesPerSecond: number): string { return bytesPerSecond ? `${bytesPerSecond / 1024} KB/s` : "unlimited"; }
function overrideFields(rule?: AutoDownloadRule): Field[] {
  const effectiveDelete = rule?.deleteAfterDownload ?? state!.settings.deleteAfterDownload;
  return [
    { name: "deletion", label: `After download (effective: ${effectiveDelete ? "delete" : "keep"})`, value: rule?.deleteAfterDownload === undefined ? "inherit" : String(rule.deleteAfterDownload), options: [["inherit", "Use global"], ["true", "Delete files from Put.io"], ["false", "Don't delete files from Put.io"]] },
    { name: "folders", label: "Source folder cleanup (requires source-file deletion; deletes remaining files; watched folders are kept)", value: rule?.deleteSourceFolders === undefined ? "inherit" : String(rule.deleteSourceFolders), options: [["inherit", "Use global"], ["true", "Delete source folders"], ["false", "Keep source folders"]] },
    { name: "speed", label: "Job speed limit in KB/s (blank = use global; 0 = explicitly unlimited)", type: "number", value: rule?.speedLimitBytesPerSecond === undefined ? "" : String(rule.speedLimitBytesPerSecond / 1024) },
  ];
}
function overrides(values: Record<string, string>) {
  const speed = values.speed === "" ? undefined : Number(values.speed);
  if (speed !== undefined && (!Number.isFinite(speed) || speed < 0)) throw new Error("Speed must be zero or a positive number.");
  return { deleteAfterDownload: values.deletion === "inherit" ? undefined : values.deletion === "true", deleteSourceFolders: values.folders === "inherit" ? undefined : values.folders === "true", speedLimitBytesPerSecond: speed === undefined ? undefined : Math.round(speed * 1024) };
}
async function manualDownload(zip: boolean) {
  const file = selectedFile; if (!file) return;
  const protect = !zip && state?.libraryVersionSupported === true && /\.(?:mkv|mp4|m4v|avi|mov|webm|ts|mpeg|mpg)$/i.test(file.name);
  const fields = overrideFields();
  if (protect) fields.unshift({ name: "version-protection", label: "Check for an existing library version", type: "checkbox", value: "false" });
  const result = await ask(`${zip ? "Download ZIP" : "Download"}: ${file.name}`, fields, "Queue download", async values => { overrides(values); });
  if (result) await run(() => zip ? api.downloadZip(file.id, overrides(result)) : api.downloadFile(file.id, { ...overrides(result), ...(protect ? { versionProtection: result["version-protection"] === "true" } : {}) }), "Download request saved.");
}
async function addRule() {
  const folder = selectedFile?.isFolder ? selectedFile : undefined;
  if (!folder || folder.id === "0") { showNotice("Select a put.io folder in Files before adding a rule.", true); return; }
  await ruleDialog(folder);
}
async function editRule() {
  const rule = state?.rules.find(item => item.id === selectedRule);
  if (rule) await ruleDialog({ id: rule.folderId, name: rule.folderName }, rule);
}
async function ruleDialog(folder: { id: string; name: string }, existing?: AutoDownloadRule) {
  const schedule = existing?.schedule;
  const generation = engineGeneration;
  const mediaSupported = state?.mediaSupported === true;
  const versionSupported = state?.libraryVersionSupported === true;
  let prepared = existing?.downloadDirectory ?? "";
  const result = await ask(`${existing ? "Edit" : "Create"} auto download: ${folder.name}`, [
    { name: "directory", label: existing ? "Destination (existing path; enter a relative folder to change)" : `Folder beneath ${state!.target?.mode === "remote" ? "server" : "local"} download root`, value: existing?.downloadDirectory ?? folder.name, required: true },
    { name: "extensions", label: "Extensions, separated by commas (blank for all)", value: existing?.extensions.join(", ") },
    { name: "minimum", label: "Minimum size (MB)", type: "number", value: String((existing?.minSizeBytes ?? 0) / 1048576) },
    { name: "structure", label: "Keep folder structure", type: "checkbox", value: String(existing?.keepFolderStructure ?? false) },
    { name: "schedule", label: `Schedule (engine time zone: ${state!.timeZone}; missed runs are skipped)`, value: schedule?.kind ?? "global", options: [["global", "Use global interval"], ["interval", "Interval"], ["daily", "Daily"], ["weekly", "Weekly"]] },
    { name: "seconds", label: "Interval seconds", type: "number", value: schedule?.kind === "interval" ? String(schedule.seconds) : "3600" },
    { name: "time", label: "Daily / weekly time", type: "time", value: schedule && schedule.kind !== "interval" ? schedule.time : "09:00" },
    { name: "day", label: "Weekly day", value: schedule?.kind === "weekly" ? String(schedule.day) : "1", options: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((day, index) => [String(index), day]) },
    ...(mediaSupported ? [
      { name: "media-enabled", label: "Clean up media for Jellyfin", type: "checkbox", value: String(existing?.media?.enabled ?? false) },
      languageField(existing?.media?.languages, "media-enabled=true"),
    ] : []),
    ...(versionSupported ? [{ name: "version-protection", label: "Protect existing library versions", type: "checkbox" as const, value: String(existing?.versionProtection ?? false) }] : []),
    ...overrideFields(existing),
  ], existing ? "Save rule" : "Add rule", async values => {
    if (generation !== engineGeneration) throw new Error("The selected engine changed. Open the rule again.");
    const minimum = Number(values.minimum); if (!Number.isFinite(minimum) || minimum < 0) throw new Error("Minimum size must be a non-negative number.");
    overrides(values);
    if (values.schedule === "interval" && (!Number.isInteger(Number(values.seconds)) || Number(values.seconds) < 1)) throw new Error("Interval must be a positive whole number of seconds.");
    if (["daily", "weekly"].includes(values.schedule) && !/^\d{2}:\d{2}$/.test(values.time)) throw new Error("Choose a valid schedule time.");
    if (!existing || values.directory !== existing.downloadDirectory) prepared = await api.prepareRuleDirectory(values.directory);
    const recurrence = values.schedule === "interval" ? { kind: "interval" as const, seconds: Number(values.seconds) } : values.schedule === "daily" ? { kind: "daily" as const, time: values.time } : values.schedule === "weekly" ? { kind: "weekly" as const, day: Number(values.day), time: values.time } : undefined;
    if (generation !== engineGeneration) throw new Error("The selected engine changed. Open the rule again.");
    const rule = { ...(versionSupported ? { versionProtection: values["version-protection"] === "true" } : {}), ...(mediaSupported ? { media: { enabled: values["media-enabled"] === "true", languages: splitLanguages(values["media-languages"]) } } : {}), folderId: folder.id, folderName: folder.name, downloadDirectory: prepared, extensions: values.extensions.split(",").map(x => x.trim()).filter(Boolean), minSizeBytes: Math.round(minimum * 1048576), keepFolderStructure: values.structure === "true", schedule: recurrence, ...overrides(values) };
    if (existing) await api.updateRule(existing.id, rule); else await api.addRule(rule);
  }, mediaSupported ? "Media cleanup puts verified matches in Jellyfin folders under this destination. Other files follow Keep folder structure. Select languages for existing subtitle downloads." : "Update the Remote server to use media cleanup.");
  if (result) await run(async () => { state = await api.getState(); render(); }, existing ? "Rule saved." : "Rule added.");
}
async function removeRule() {
  const id = selectedRule;
  if (!id) return;
  const result = await ask("Remove selected rule?", [], "Remove");
  if (result)
    await run(async () => {
      await api.removeRule(id);
      selectedRule = undefined;
      state = await api.getState();
      render();
    }, "Rule removed.");
}
api.onMagnetDestination(id => {
  const dialog = $<HTMLDialogElement>("magnet-destination");
  const folders = $("magnet-folders"), status = $("magnet-status");
  const save = $<HTMLButtonElement>("magnet-save");
  const path = [{ id: "0", name: "put.io files" }];
  let open = true;

  async function browse() {
    const folder = path[path.length - 1];
    $("magnet-path").textContent = path.map(entry => entry.name).join(" / ");
    folders.replaceChildren();
    save.disabled = true;
    setCopyableMessage(status, "Loading folders…");
    try {
      const entries = await api.listMagnetFolders(id, folder.id);
      if (!open) return;
      if (path.length > 1) folders.append(button("Up one folder", "magnet-up", () => { path.pop(); void browse(); }));
      for (const entry of entries) {
        folders.append(button(entry.name, "magnet-folder-" + entry.id, () => { path.push(entry); void browse(); }));
      }
      setCopyableMessage(status, entries.length ? "" : "No subfolders here.");
      save.disabled = false;
    } catch {
      if (!open) return;
      setCopyableMessage(status, "Could not load folders. Check your put.io connection.");
      folders.append(button("Retry", "magnet-retry", () => void browse()));
      if (path.length > 1) folders.append(button("Up one folder", "magnet-up", () => { path.pop(); void browse(); }));
    }
  }

  function finish(folder: string | null) {
    open = false;
    dialog.close();
    void api.finishMagnetDestination(id, folder).catch(() => showNotice("Could not confirm the magnet destination.", true));
  }
  $("magnet-cancel").onclick = () => finish(null);
  dialog.oncancel = event => { event.preventDefault(); finish(null); };
  save.onclick = () => finish(path[path.length - 1].id);
  dialog.showModal();
  void browse();
});

api.onDesktopUpdateStatus(receiveDesktopUpdate);
void requestDesktopUpdate("status");
void api.getBuildIdentity().then(identity => {
  buildIdentity = identity;
  if (state && current === "settings" && settingsTab === "about") render();
}).catch(() => { /* About remains available even if identity cannot be read. */ });

api.onState((next) => {
  const previous = state;
  state = next;
  renderTarget();
  renderLibraryCheck();
  const targetChanged = JSON.stringify(previous?.target) !== JSON.stringify(next.target);
  const tokenChanged = previous?.hasToken !== next.hasToken;
  const movesChanged = previous?.fileMovesSupported !== next.fileMovesSupported;
  const jobsChanged = JSON.stringify(previous?.jobs) !== JSON.stringify(next.jobs) || previous?.paused !== next.paused;
  const rulesChanged = JSON.stringify(previous?.rules) !== JSON.stringify(next.rules) || previous?.scanStatus !== next.scanStatus || previous?.paused !== next.paused;
  const settingsOpen = current === "settings" && !search && view.querySelector(".settings-layout");
  if (settingsOpen && (settingsTab === "local" || settingsTab === "remote" || settingsTab === "desktop" || settingsTab === "connections")) {
    const settingsChanged = JSON.stringify(previous?.settings) !== JSON.stringify(next.settings) ||
      JSON.stringify(previous?.roots) !== JSON.stringify(next.roots) || previous?.stagingNotice !== next.stagingNotice;
    if (targetChanged) {
      if (settingsTab === "remote") refreshSettings(input => input.id.startsWith("remote-"));
      else render();
      return;
    }
    if (settingsChanged) { refreshSettings(); return; }
  }
  if ((targetChanged || tokenChanged) && search) clearSearch();
  if (search && (jobsChanged || rulesChanged)) { render(); return; }
  if (targetChanged || tokenChanged || (current === "files" && movesChanged) || (current === "downloads" && jobsChanged) || (current === "rules" && rulesChanged)) {
    if (current === "settings" && !view.querySelector(".search-results") && view.querySelector(".settings-layout")) renderToolbar();
    else render();
  }
});
void run(async () => {
  remoteConfig = await api.getRemoteConnection();
  desktopIntegration = await api.getDesktopIntegration();
  state = await api.getState();
  if (!state.hasToken) { current = "settings"; settingsTab = "connections"; }
  render();
  if (state.hasToken) await refreshFiles();
});
