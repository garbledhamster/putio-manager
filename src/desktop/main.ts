import { mkdtempSync, mkdirSync, readFileSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell, Tray, nativeImage, Menu, clipboard } from "electron";
import { showCopyableDialog } from "./copy-dialog";
import { DesktopAdapter, smokeDesktopAdapter, integrationStatus, setStartup, setMagnet, submitMagnet, MagnetQueue } from "./platform";
import { mediaFixtureTransport, startFixture } from "./smoke-fixture";
import { runUiScenario } from "./ui-scenario";
import { createEngine, ApplicationEngine, EngineStartupFailure, QuiescentEngineOwner } from "../engine/engine";
import { EngineClient, EngineCommand, EngineSnapshot } from "../engine/contracts";
import { startRemoteServer } from "../server/server";
import { canSendMediaCredentials, RemoteEngine } from "../remote/client";
import { mediaProviderPage } from "../media";
import { defaultSettings } from "../core/settings";
import { RemoteFile, Settings, Snapshot, validateAccountLink } from "../shared";
import { runAgentCommand, safeAgentError } from "../server/agent-cli";
import { readSettingsInput } from "../server/cli-input";
import {DesktopUpdater} from './app-updates';
import {createWindowsUpdateAdapter,readWindowsUpdateOutcome} from './windows-updates';
import {createNativeUpdateAdapter,readNativeUpdateOutcome} from './platform-updates';
import {DesktopUpdateFailure} from './update-errors';
import type {DesktopUpdateAdapter,NativeUpdateContext} from './update-types';
import {updateAction,performUpdateAction,publicUpdateStatus,updateCliFailure} from './update-cli';
import {createUpdateRequest,consumeUpdateRequest,replyUpdateRequest,waitUpdateResponse,removeUpdateRequest} from './desktop-update-control';

// GUI launches may inherit a logging pipe that closes before Electron writes a warning.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
  });
}

const smoke = process.argv.includes("--smoke-test");
function getBuildIdentity() {
  let edition = "Development", build = "unknown";
  try {
    const record = JSON.parse(readFileSync(path.join(__dirname, "../build-identity.json"), "utf8"));
    if (["Candidate", "Release"].includes(record.edition) && /^(?:[0-9a-f]{12}|unknown)(?: \(modified\))?$/.test(record.build)) {
      edition = record.edition;
      build = record.build;
    }
  } catch { /* Source-only runs can predate a packaged build record. */ }
  return { product: "Put.io Manager", version: app.getVersion(), edition, build };
}
const agentMode = process.argv.includes("--agent");
const appUpdateMode=process.argv.includes('--app-update');
const flushCliOutput=()=>new Promise<void>(resolve=>process.stdout.write('',()=>resolve()));
// Keep the established profile identity through portable and installed editions.
app.setName('putio-manager');
const smokeDir = smoke ? mkdtempSync(path.join(os.tmpdir(), "putio-smoke-")) : "";
if (smoke) app.setPath("userData", smokeDir);
let window: BrowserWindow;
const startupSupported = process.platform === "win32" || process.platform === "darwin";
const magnetSupported = app.isPackaged && ["win32", "darwin", "linux"].includes(process.platform);
const integration: DesktopAdapter = smoke ? smokeDesktopAdapter(startupSupported, magnetSupported) : {
  startupSupported,
  magnetSupported,
  getStartup: () => app.getLoginItemSettings().openAtLogin,
  setStartup: enabled => app.setLoginItemSettings({ openAtLogin: enabled }),
  getMagnet: () => app.isDefaultProtocolClient("magnet"),
  setMagnet: enabled => enabled ? app.setAsDefaultProtocolClient("magnet") : app.removeAsDefaultProtocolClient("magnet"),
};
async function showMagnetMessage(message: string, type: "info" | "error") {
  if (smoke) return;
  await showCopyableDialog(message, async detail => (await dialog.showMessageBox(window, { type, message, detail, buttons: ["OK", "Copy"], defaultId: 0, cancelId: 0, noLink: true })).response, text => clipboard.writeText(text));
}
let magnetPrompt: {
  id: string;
  target: ReturnType<typeof captureTarget>;
  folders: Set<string>;
  finish: (folder: string | null) => void;
} | undefined;

async function chooseMagnetFolder(target: ReturnType<typeof captureTarget>) {
  if (window.isDestroyed()) return null;
  if (!smoke) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }
  const id = randomUUID();
  const contents = window.webContents;
  let cancel!: () => void;
  try {
    return await new Promise<string | null>(resolve => {
      cancel = () => resolve(null);
      magnetPrompt = { id, target, folders: new Set(["0"]), finish: resolve };
      contents.once("render-process-gone", cancel);
      window.once("closed", cancel);
      contents.send("magnet-destination", id);
    });
  } finally {
    contents.removeListener("render-process-gone", cancel);
    window.removeListener("closed", cancel);
    magnetPrompt = undefined;
  }
}

async function handleMagnet(value: string) {
  try {
    let submitted = false;
    await submitMagnet(value, async uri => {
      const target = captureTarget();
      const folder = await chooseMagnetFolder(target);
      if (folder === null) return;
      assertTarget(target);
      await target.engine.execute("addTransfer", [uri, folder]);
      submitted = true;
    });
    if (!submitted) return false;
    await showMagnetMessage("Transfer added to put.io.", "info");
    return true;
  } catch {
    await showMagnetMessage("Could not add the magnet transfer. Check the link and selected engine connection.", "error");
    return false;
  }
}
const magnets = new MagnetQueue(handleMagnet);

if (!smoke && !agentMode && !appUpdateMode) {
  if (!app.requestSingleInstanceLock()) app.exit(0);
  else {
    magnets.receive(process.argv);
    app.on("second-instance", (_event, args, _workingDirectory, additionalData) => {
      if(additionalData&&Object.hasOwn(additionalData,'putioUpdateRequest')){dispatchUpdateRequest((additionalData as {putioUpdateRequest?:unknown}).putioUpdateRequest);return;}
      if(args.includes('--app-update'))return;
      if (window && !window.isDestroyed()) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } magnets.receive(args);
    });
    app.on("open-url", (event, url) => { event.preventDefault(); magnets.receive([url]); });
  }
}
let tray: Tray | undefined;
let quitting = false;
let fixtureBase: string | undefined;
let client: EngineClient | undefined;
let local: ApplicationEngine | undefined;
let retainedOwner: QuiescentEngineOwner | undefined;
let unsubscribe: (() => void) | undefined;
let mode: "local" | "remote" = "local";
let config: { url: string; label: string; encryptedToken: string; mode: "local" | "remote" } = { url: "", label: "Remote Engine", encryptedToken: "", mode: "local" };
let latest: Snapshot | undefined;
let targetUpdates: Promise<unknown> = Promise.resolve();
let targetGeneration = 0;
let updatePreparing=false,updateQuiesced=false;
let startupFinishedResolve!:()=>void;
const startupFinished=new Promise<void>(resolve=>{startupFinishedResolve=resolve});
function assertOperational(){if(updatePreparing)throw new Error('The desktop is preparing an update. Restart the app if the update does not finish.');}
function updateTarget<T>(operation: () => Promise<T>): Promise<T> {
  assertOperational();
  const result = targetUpdates.catch(() => {}).then(()=>{assertOperational();return operation()});
  targetUpdates = result;
  return result;
}
// Smoke mode uses only disposable fixture credentials and a process-local key.
// Normal launches always require the operating system's secure storage.
const credentials = smoke ? (() => {
  const key = randomBytes(32);
  return {
    available: () => true,
    encrypt: (value: string) => {
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
      const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    },
    decrypt: (value: Buffer) => {
      const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
})() : {
  available: () => safeStorage.isEncryptionAvailable() && (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text"),
  encrypt: (s: string) => safeStorage.encryptString(s),
  decrypt: (b: Buffer) => safeStorage.decryptString(b),
};
let desktopTooltips: boolean | undefined;
const preferencePath = () => path.join(app.getPath("userData"), "desktop-preferences.json");
async function saveDesktopTooltips(value: boolean) {
  const temporary = preferencePath() + "." + randomUUID() + ".tmp";
  try {
    await fs.mkdir(app.getPath("userData"), { recursive: true });
    await fs.writeFile(temporary, JSON.stringify({ showToolTips: value }), { mode: 0o600, flag: "wx" });
    await fs.rename(temporary, preferencePath());
    desktopTooltips = value;
  } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
}
const configPath = () => path.join(app.getPath("userData"), "remote-client.json");
async function saveConfig(value = config) {
  const file = configPath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file + ".tmp", JSON.stringify(value), { mode: 0o600 });
  await fs.rename(file + ".tmp", file);
}
async function loadConfig() {
  try {
    const preference = JSON.parse(await fs.readFile(preferencePath(), "utf8"));
    if (typeof preference.showToolTips !== "boolean") throw new Error();
    desktopTooltips = preference.showToolTips;
  } catch (error: any) { if (error.code !== "ENOENT") throw new Error("Could not read desktop preferences."); }
  try {
    const data = JSON.parse(await fs.readFile(configPath(), "utf8"));
    if (typeof data.url !== "string" || typeof data.label !== "string" || typeof data.encryptedToken !== "string" || !["local", "remote"].includes(data.mode)) throw new Error();
    config = data;
  } catch (error: any) { if (error.code !== "ENOENT") throw new Error("Could not read remote connection settings."); }
}
const target = (status: "connected" | "connecting" | "error", message?: string) => ({ mode, label: mode === "local" ? "Local" : config.label, status, message });
function publish(value: Snapshot) {
  latest = value;
  if (window && !window.isDestroyed()) window.webContents.send("state", value);
}
function decorated(value: EngineSnapshot): Snapshot {
  return { ...value, mediaCredentialsEditable: value.mediaSupported === true && value.secureStorageAvailable && (mode === "local" || canSendMediaCredentials(config.url)), settings: { ...value.settings, showToolTips: desktopTooltips ?? value.settings.showToolTips, autoStartApplication: integration.startupSupported && integration.getStartup() }, target: target("connected"), account: value.connection, roots: value.roots, paused: value.paused };
}
function unavailable(message: string): Snapshot {
  return { settings: { ...defaultSettings, showToolTips: desktopTooltips ?? defaultSettings.showToolTips, autoStartApplication: integration.startupSupported && integration.getStartup() }, hasToken: false, secureStorageAvailable: credentials.available(), rules: [], jobs: [], scanStatus: "unavailable", timeZone: "", nextRuleRuns: {}, target: target("error", message), roots: [] };
}
function bind(channel: string, handler: (...args: any[]) => unknown) {
  ipcMain.handle(channel, (event, ...args) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== window.webContents.getURL()) throw new Error("Invalid request origin.");
    return handler(...args);
  });
}
async function switchEngine(next: "local" | "remote") {
  if (retainedOwner) {
    try { await retainedOwner.close(); retainedOwner = undefined; }
    catch { publish(unavailable("A previous engine still owns files that could not be safely closed. Close the app to finish recovery.")); return latest!; }
  }
  const nextConfig = { ...config, mode: next };
  await saveConfig(nextConfig);
  targetGeneration++; config = nextConfig; mode = next;
  unsubscribe?.(); unsubscribe = undefined;
  const old = client; client = undefined; local = undefined;
  publish(unavailable(next === "remote" ? "Connecting to remote server…" : "Starting Local…"));
  if (old) {
    try { await old.close(); }
    catch { retainedOwner = { close: () => old.close() }; publish(unavailable("Could not close the previous engine; it still owns its state.")); return latest!; }
  }
  try {
    if (next === "local") {
      local = await createEngine({ stateDirectory: app.getPath("userData"), credentials, apiBase: fixtureBase, label: "Local", ...(smoke ? { transport: mediaFixtureTransport } : {}) });
      client = local;
      if (smoke) {
        const dir = path.join(smokeDir, "downloads"); mkdirSync(dir, { recursive: true }); local.allowDirectory(dir);
        await local.execute("saveSettings", [{ downloadDirectory: dir }]);
      }
    } else {
      if (!config.url || !config.encryptedToken) throw new Error("Configure the server address and client credential in Settings.");
      if (!credentials.available()) throw new Error("Secure storage is unavailable for the remote server credential.");
      let token: string;
      try { token = credentials.decrypt(Buffer.from(config.encryptedToken, "base64")); } catch { throw new Error("Could not unlock the remote server credential."); }
      client = new RemoteEngine({ url: config.url, token });
    }
    const selected = client;
    unsubscribe = selected.subscribe(s => { if (client === selected) publish(decorated(s)); }, e => { if (client === selected) publish(unavailable(e.message)); });
    try {
      const s = await selected.getSnapshot();
      if (client === selected) {
        if (desktopTooltips === undefined) await saveDesktopTooltips(s.settings.showToolTips);
        publish(decorated(s));
      }
    }
    catch (e) { if (client === selected) publish(unavailable(e instanceof Error ? e.message : "Connection failed.")); }
  } catch (e) {
    if (e instanceof EngineStartupFailure) retainedOwner = e.owner;
    publish(unavailable(e instanceof Error ? e.message : "Connection failed."));
  }
  return latest!;
}
function selected(): EngineClient { assertOperational(); if (!client) throw new Error("The selected engine is unavailable. Check Settings."); return client; }
function captureTarget() { return { engine: selected(), generation: targetGeneration }; }
function assertTarget(target: { engine: EngineClient; generation: number }) {
  assertOperational();
  if (client !== target.engine || targetGeneration !== target.generation) throw new Error("Engine selection changed. Try again.");
}
async function state() {
  let context: ReturnType<typeof captureTarget>;
  try { context = captureTarget(); } catch (e) { return unavailable(e instanceof Error ? e.message : "Connection failed."); }
  try { const snapshot = await context.engine.getSnapshot(); assertTarget(context); return decorated(snapshot); }
  catch (e) { assertTarget(context); return unavailable(e instanceof Error ? e.message : "Connection failed."); }
}
async function command(command: EngineCommand, args: unknown[] = []) { return selected().execute(command, args, ["downloadFile", "downloadZip", "retryDownload"].includes(command) ? randomUUID() : undefined); }
async function configureRemote(input: {url: string; label: string; token?: string}) {
    if (!input || typeof input.url !== "string" || typeof input.label !== "string" || input.label.length > 80 || (input.token !== undefined && typeof input.token !== "string")) throw new Error("Invalid remote configuration.");
    let url: URL; try { url = new URL(input.url); } catch { throw new Error("Invalid remote endpoint."); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || !["", "/"].includes(url.pathname)) throw new Error("Invalid remote endpoint.");
    let encryptedToken = config.encryptedToken;
    if (input.token) {
      if (!/^[A-Za-z0-9_-]{43,256}$/.test(input.token)) throw new Error("Invalid client credential.");
      if (!credentials.available()) throw new Error("Secure storage is unavailable; cannot save the client credential.");
      encryptedToken = credentials.encrypt(input.token).toString("base64");
    }
    const nextConfig = { ...config, url: url.origin, label: input.label.trim() || "Remote Engine", encryptedToken }; await saveConfig(nextConfig); targetGeneration++; config = nextConfig;
    return { url: config.url, label: config.label, hasCredential: !!config.encryptedToken };
}
function bindHandlers() {
  for(const [channel,action]of [['getDesktopUpdateStatus','status'],['checkDesktopUpdate','check'],['installDesktopUpdate','install'],['cancelDesktopUpdate','cancel']] as const)bind(channel,async(...args:unknown[])=>{
    if(args.length)throw new Error('Invalid update request.');
    const result=await performUpdateAction(await desktopUpdater(),action);return result.value;
  });
  bind("getState", state);
  bind("listMagnetFolders", async (id: unknown, parent: string) => {
    const prompt = magnetPrompt;
    if (!prompt || prompt.id !== id || !prompt.folders.has(parent)) throw new Error("This folder picker has closed.");
    assertTarget(prompt.target);
    const files = await prompt.target.engine.execute("listFiles", [parent]) as RemoteFile[];
    assertTarget(prompt.target);
    const folders = files.filter(file => file.isFolder).map(({ id, name }) => ({ id, name }));
    for (const folder of folders) prompt.folders.add(folder.id);
    return folders;
  });
  bind("finishMagnetDestination", (id: unknown, folder: string | null) => {
    const prompt = magnetPrompt;
    if (!prompt || prompt.id !== id) return;
    if (folder !== null && !prompt.folders.has(folder)) throw new Error("Choose a put.io folder.");
    prompt.finish(folder);
  });
  bind("getBuildIdentity", getBuildIdentity);
  bind("getDesktopIntegration", () => integrationStatus(integration));
  bind("setMagnetRegistration", (enabled: unknown) => { assertOperational();if (typeof enabled !== "boolean") throw new Error("Invalid magnet registration choice."); return setMagnet(integration, enabled); });
  bind("getRemoteConnection", () => ({ url: config.url, label: config.label, hasCredential: !!config.encryptedToken }));
  bind("configureRemote", (input: {url: string; label: string; token?: string}) => updateTarget(async () => {
    const result = await configureRemote(input);
    if (mode === "remote") await switchEngine("remote");
    return result;
  }));
  bind("selectEngine", async (next: unknown) => {
    if (next !== "local" && next !== "remote") throw new Error("Invalid engine.");
    return updateTarget(() => {
      if (mode === next && client && latest?.target?.status === "connected") return state();
      return switchEngine(next);
    });
  });
  bind("connectAccount", async () => {
    const context = captureTarget(); const engine = context.engine;
    const link = await engine.execute("beginAccountLink") as { url: string; expiresAt: string };
    try { assertTarget(context); } catch (error) { await engine.execute("cancelAccountLink").catch(() => {}); throw error; }
    try { await shell.openExternal(validateAccountLink(link.url)); }
    catch { await engine.execute("cancelAccountLink"); throw new Error("Could not open the account link."); }
    const deadline = Date.parse(link.expiresAt);
    while (Date.now() < deadline) {
      assertTarget(context);
      const snap = await engine.getSnapshot();
      assertTarget(context);
      if (snap.connection.status === "connected") return decorated(snap);
      if (snap.connection.status === "error") throw new Error(snap.connection.message || "Account connection failed.");
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    await engine.execute("cancelAccountLink"); throw new Error("Account connection expired.");
  });
  for (const name of ["listFiles", "moveFile", "renameFile", "createFolder", "deleteFile", "downloadFile", "downloadZip", "cancelDownloads", "clearDownloads", "clearTransfers", "listTransfers", "addTransfer", "cancelTransfer", "addRule", "updateRule", "prepareRuleDirectory", "removeRule", "checkRules", "pause", "resume", "retryDownload", "reviewLibraryVersion"] as EngineCommand[]) bind(name, (...args) => command(name, args.filter((arg, index) => arg !== undefined || index < args.length - 1)));
  for (const name of ["previewMedia", "applyMedia", "retryMediaSubtitles"] as const) bind(name, async (...args) => {
    const context = captureTarget();
    if (!(await context.engine.getSnapshot()).mediaSupported) throw new Error("Update the remote engine to edit media.");
    assertTarget(context);
    const result = await context.engine.execute(name, args);
    assertTarget(context);
    return result;
  });
  for (const name of ["listExistingMedia", "previewExistingMedia", "applyExistingMedia", "getExistingMediaOperation", "verifyMediaProvider"] as const) {
    bind(name, async (input: unknown) => {
      const context = captureTarget();
      const result = await context.engine.execute(name, [input]);
      assertTarget(context);
      return result;
    });
  }
  bind("openMediaProviderPage", async (provider: unknown) => {
    const url = mediaProviderPage(provider);
    if (!smoke) await shell.openExternal(url);
  });
  bind("saveMediaProviders", async (input: unknown) => {
    const context = captureTarget();
    const snapshot = await context.engine.getSnapshot();
    assertTarget(context);
    if (!snapshot.mediaSupported) throw new Error("Update the remote engine to edit media.");
    if (!snapshot.secureStorageAvailable) throw new Error("Secure storage is unavailable for media credentials.");
    const result = await context.engine.execute("saveMediaProviders", [input]) as EngineSnapshot;
    assertTarget(context);
    return decorated(result);
  });
  bind("saveSettings", async (patch: Partial<Settings> & {token?: string}) => {
    if (mode === "remote" && patch?.token) throw new Error("Use Connect with put.io to authorize the remote server.");
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Invalid settings.");
    const { autoStartApplication, showToolTips, ...enginePatch } = patch;
    if (showToolTips !== undefined && typeof showToolTips !== "boolean") throw new Error("Invalid tooltip preference.");
    const context = Object.keys(enginePatch).length ? captureTarget() : undefined;
    const previousStartup = integration.startupSupported && integration.getStartup();
    if (autoStartApplication !== undefined) {
      if (typeof autoStartApplication !== "boolean") throw new Error("Invalid login startup setting.");
      setStartup(integration, autoStartApplication);
    }
    try {
      const result = context ? await context.engine.execute("saveSettings", [enginePatch]) as EngineSnapshot : undefined;
      if (context) assertTarget(context);
      if (showToolTips !== undefined) await saveDesktopTooltips(showToolTips);
      const snapshot = result ? decorated(result) : { ...(latest ?? unavailable("Choose an engine.")) };
      snapshot.settings = { ...snapshot.settings, showToolTips: desktopTooltips ?? snapshot.settings.showToolTips,
        autoStartApplication: integration.startupSupported && integration.getStartup() };
      publish(snapshot);
      return snapshot;
    } catch (error) {
      if (autoStartApplication !== undefined) { try { setStartup(integration, previousStartup); } catch {} }
      throw error;
    }
  });
  bind("selectDownloadRoot", async (id: string, relative?: string) => {
    const context = captureTarget();
    const result = await context.engine.execute("selectDownloadRoot", relative === undefined ? [id] : [id, relative]) as EngineSnapshot;
    assertTarget(context); return decorated(result);
  });
  bind("chooseDirectory", async () => {
    if (mode !== "local" || !local) throw new Error("Choose a configured remote server root in Settings.");
    const context = captureTarget(); const localEngine = local;
    const result = await dialog.showOpenDialog(window, { properties: ["openDirectory", "createDirectory"] });
    assertTarget(context);
    const chosen = result.canceled ? null : (result.filePaths[0] ?? null); if (chosen) localEngine.allowDirectory(chosen); return chosen;
  });
  bind("openDownloadDirectory", async () => {
    if (mode !== "local") throw new Error("Remote server folders cannot be opened on this computer.");
    const context = captureTarget();
    const dir = (await context.engine.getSnapshot()).settings.downloadDirectory;
    assertTarget(context);
    if (!dir) throw new Error("Choose a download directory first.");
    if (await shell.openPath(dir)) throw new Error("Could not open the download directory.");
  });
  bind("openTokenPage", () => shell.openExternal("https://app.put.io/settings/account"));
}
let updaterPromise:Promise<DesktopUpdater>|undefined;
let cliHandoffAcknowledged=false;
function desktopUpdater():Promise<DesktopUpdater>{
  return updaterPromise??= (async()=>{
    const context:NativeUpdateContext={platform:process.platform,arch:process.arch,currentVersion:app.getVersion(),isPackaged:app.isPackaged,resourcesDirectory:process.resourcesPath,applicationDirectory:process.platform==='darwin'?path.resolve(path.dirname(process.execPath),'..','..'):path.dirname(process.execPath),executablePath:process.execPath,userDataDirectory:app.getPath('userData'),quitApplication:()=>{quitting=true;if(!appUpdateMode)app.quit()}};
    const fakeVersion=app.getVersion().split('.').map((value,index)=>index===2?String(Number(value)+1):value).join('.');
    const nativeAdapter:DesktopUpdateAdapter=smoke?{supported:true,prepare:async(_release,signal,progress)=>{for(const percent of[0,42,100]){if(signal.aborted)throw new DesktopUpdateFailure('installer-cancelled');progress({phase:'downloading',percent});await new Promise(resolve=>setTimeout(resolve,50));}throw new DesktopUpdateFailure('signature-invalid')},handoff:async()=>{throw new Error('Smoke tests must never hand off an installer.')}}:process.platform==='win32'?createWindowsUpdateAdapter(context):createNativeUpdateAdapter(context);
    const adapter:DesktopUpdateAdapter=process.platform==='darwin'&&!smoke?{
      supported:nativeAdapter.supported,
      prepare:(...args)=>nativeAdapter.prepare(...args),cancel:()=>nativeAdapter.cancel?.()??Promise.resolve(),
      handoff:async prepared=>{
        // Sparkle can terminate this CLI host itself. Flush its one controlled
        // acknowledgement before any native installer is allowed to start.
        if(appUpdateMode){const value=publicUpdateStatus((await desktopUpdater()).status());process.stdout.write(JSON.stringify({ok:true,accepted:true,value})+'\n');await flushCliOutput();cliHandoffAcknowledged=true;}
        await nativeAdapter.handoff(prepared);
      }
    }:nativeAdapter;
    const previousOutcome=smoke?undefined:await (process.platform==='win32'?readWindowsUpdateOutcome:readNativeUpdateOutcome)(context.userDataDirectory,context.currentVersion);
    return new DesktopUpdater({currentVersion:context.currentVersion,platform:context.platform,arch:context.arch,adapter,previousOutcome,
      ...(smoke?{releaseCheck:async()=>{const platform=process.platform==='win32'?'windows':process.platform==='darwin'?'macos':'linux';return{version:fakeVersion,platform,arch:process.arch as 'x64'|'arm64',asset:{name:'generated-fixture',url:'https://github.com/garbledhamster/putio-manager/releases/download/generated/fixture',bytes:1,sha256:'0'.repeat(64)},assets:[]}}}:{}),
      onStatus:status=>{if(window&&!window.isDestroyed()){window.webContents.send('desktop-update-status',publicUpdateStatus(status));if(updatePreparing&&status.phase==='failed')publish(unavailable('The desktop stopped for an update. Restart Putio Manager before you start more work.'))}},
      beforeInstall:async()=>{
        if(smoke)throw new Error('A generated fixture cannot install updates.');
        if(!appUpdateMode)await startupFinished;
        updatePreparing=true;
        targetGeneration++;
        await targetUpdates.catch(()=>{});
        magnetPrompt?.finish(null);
        // Remote.close only disconnects this desktop. It never stops the server.
        if(retainedOwner){await retainedOwner.close();retainedOwner=undefined;}
        if(client){await client.close();client=undefined;local=undefined;}
        unsubscribe?.();unsubscribe=undefined;updateQuiesced=true;
      }});
  })();
}
async function handleUpdateRequest(id:unknown):Promise<void>{
  try{await app.whenReady();const action=await consumeUpdateRequest(app.getPath('userData'),id);const result=await performUpdateAction(await desktopUpdater(),action,true);await replyUpdateRequest(app.getPath('userData'),id,result)}
  catch(error){await replyUpdateRequest(app.getPath('userData'),id,updateCliFailure(error)).catch(()=>{})}
}
const updateRequests=new Set<Promise<void>>();
function dispatchUpdateRequest(id:unknown):void{
  if(updateRequests.size>=8)return;
  const operation=handleUpdateRequest(id).finally(()=>updateRequests.delete(operation));updateRequests.add(operation);
}
async function runUpdateCli():Promise<void>{
  let exitCode=1;
  try{
    const action=updateAction(process.argv.slice(process.argv.indexOf('--app-update')+1));
    if(agentMode||smoke)throw new Error('update-failed');
    const directory=app.getPath('userData'),id=await createUpdateRequest(directory,action);
    if(!app.requestSingleInstanceLock({putioUpdateRequest:id})){
      const response=await waitUpdateResponse(directory,id) as {ok?:unknown;accepted?:unknown;value?:unknown};
      if(!response||typeof response.ok!=='boolean'||!response.value)throw new Error('update-failed');
      const value=publicUpdateStatus(response.value as import('./update-types').DesktopUpdateStatus);
      process.stdout.write(JSON.stringify({ok:response.ok,...(response.accepted===true?{accepted:true}:{}),value})+'\n');exitCode=response.ok?0:1;
    }else{
      await removeUpdateRequest(directory,id);
      if(action!=='install')app.releaseSingleInstanceLock();
      else app.on('second-instance',(_event,_args,_cwd,data)=>{if(data&&Object.hasOwn(data,'putioUpdateRequest'))dispatchUpdateRequest((data as {putioUpdateRequest?:unknown}).putioUpdateRequest)});
      const result=await performUpdateAction(await desktopUpdater(),action);if(!cliHandoffAcknowledged)process.stdout.write(JSON.stringify(result)+'\n');exitCode=result.ok?0:1;
    }
  }catch(error){if(!cliHandoffAcknowledged)process.stdout.write(JSON.stringify(updateCliFailure(error))+'\n')}
  finally{await Promise.allSettled([...updateRequests]);await flushCliOutput();quitting=true;app.exit(exitCode)}
}
app.whenReady().then(async () => {
  if(appUpdateMode){await runUpdateCli();return;}
  if (agentMode) {
    // Agent administration never creates a window, starts a Local engine or exposes a credential.
    const args = process.argv.slice(process.argv.indexOf("--agent") + 1);
    let remote: RemoteEngine | undefined;
    let exitCode = 1;
    try {
      if (["help", "--help", "-h"].includes(args[0])) {
        const unused: EngineClient = { getSnapshot: async () => { throw new Error(); }, execute: async () => { throw new Error(); }, subscribe: () => () => {}, close: async () => {} };
        exitCode = await runAgentCommand(unused, args, line => process.stdout.write(line));
      } else {
        await loadConfig();
        if (config.mode !== "remote") throw new Error("Configure the server address and client credential in Settings.");
        if (!config.url || !config.encryptedToken || !credentials.available()) throw new Error("Could not unlock the remote server credential.");
        const token = credentials.decrypt(Buffer.from(config.encryptedToken, "base64"));
        remote = new RemoteEngine({ url: config.url, token });
        const selectedRemote: EngineClient = {
          getSnapshot: async () => ({ ...await remote!.getSnapshot(), target: { mode: "remote", label: "", status: "connected" } }),
          execute: (command, input, requestId) => remote!.execute(command, input, requestId),
          subscribe: (listener, onError) => remote!.subscribe(listener, onError),
          close: () => remote!.close(),
        };
        exitCode = await runAgentCommand(selectedRemote, args, line => process.stdout.write(line), await readSettingsInput(args));
      }
    } catch (error) { process.stdout.write(JSON.stringify({ ok: false, error: safeAgentError(error) }) + "\n"); }
    finally { await remote?.close(); await flushCliOutput(); app.exit(exitCode); }
    return;
  }
  if (process.argv.includes("--verify-startup")) {
    if (smoke) throw new Error("Native startup verification is unavailable during smoke tests.");
    if (!app.isPackaged || !integration.startupSupported) throw new Error("Native startup verification requires a supported packaged application.");
    const previous = integration.getStartup();
    try { setStartup(integration, true); setStartup(integration, false); }
    finally { setStartup(integration, previous); }
    console.log("NATIVE STARTUP VERIFIED; previous preference restored."); app.exit(0); return;
  }
  const fixture = smoke ? await startFixture() : undefined; fixtureBase = fixture?.base;
  await loadConfig();
  const bootstrap = process.argv.find(arg => arg.startsWith("--configure-remote="));
  if (bootstrap) {
    const file = bootstrap.slice("--configure-remote=".length);
    if (!path.isAbsolute(file)) throw new Error("Remote bootstrap path must be absolute.");
    try {
      const input = JSON.parse(await fs.readFile(file, "utf8"));
      if (!input || typeof input.token !== "string" || !input.token) throw new Error();
      await configureRemote(input);
      await fs.unlink(file);
    } catch { throw new Error("Could not apply remote bootstrap configuration."); }
    console.log("REMOTE CONFIGURED"); app.quit(); return;
  }
  bindHandlers();
  const icon = nativeImage.createFromPath(path.join(__dirname, "../ui/branding/putio-manager.png"));
  if (icon.isEmpty()) throw new Error("Application icon is unavailable.");
  window = new BrowserWindow({ width: 892, height: 510, minWidth: 340, minHeight: 360, icon, ...(smoke ? { show: false } : {}), webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true, nodeIntegration: false, ...(smoke ? { backgroundThrottling: false } : {}) } });
  const identity = getBuildIdentity();
  window.setTitle(`${identity.product} ${identity.version} · ${identity.edition} · ${identity.build}`);
  window.on("page-title-updated", event => event.preventDefault());
  if (smoke) window.on("show", () => { throw new Error("Smoke window became visible."); });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", event => event.preventDefault());
  window.on("minimize", () => { if (tray) window.hide(); });
  window.on("close", event => {
    if (!quitting && tray) {
      event.preventDefault();
      window.hide();
    }
  });
  if (!smoke) {
    tray = new Tray(icon.resize({ width: 16, height: 16 }));
    const showWindow = () => {
      if (quitting || window.isDestroyed()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    };
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Show", click: showWindow },
      { label: "Quit", click: () => app.quit() },
    ]));
    tray.setToolTip("Putio Manager");
    tray.on("double-click", showWindow);
  }
  await switchEngine(config.mode);
  startupFinishedResolve();
  await window.loadFile(path.join(__dirname, "../ui/index.html"));
  magnets.start();
  if (smoke) {
    const remoteDir = path.join(smokeDir, "remote-state"), rootDir = path.join(smokeDir, "remote-downloads");
    mkdirSync(rootDir, { recursive: true });
    const remoteFixture = await createEngine({ stateDirectory: remoteDir, credentials, apiBase: fixtureBase, roots: [{ id: "fixture", label: "Fixture root", path: rootDir }], ...(process.argv.includes("--existing-media-only") ? {} : { token: "fixture-token" }), transport: mediaFixtureTransport, label: "Fixture server" });
    const fixtureToken = randomBytes(32).toString("base64url");
    const delayedFixture: EngineClient = {
      getSnapshot: async () => { await new Promise(resolve => setTimeout(resolve, 600)); return remoteFixture.getSnapshot(); },
      execute: (command, args, requestId) => remoteFixture.execute(command, args, requestId),
      subscribe: (listener, onError) => remoteFixture.subscribe(listener, onError),
      close: () => remoteFixture.close(),
    };
    const server = await startRemoteServer(delayedFixture, { host: "127.0.0.1", port: 0, clientToken: fixtureToken });
    const address = server.address;
    if (!address || typeof address === "string") throw new Error("Fixture server address unavailable.");
    await runUiScenario(window, { url: `http://127.0.0.1:${address.port}`, token: fixtureToken }, () => magnets.receive(["magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567"]));
    await server.close(); await remoteFixture.close(); const arg = process.argv.find(v => v.startsWith("--screenshot=")); if (arg) await fs.writeFile(arg.slice(13), (await window.webContents.capturePage()).toPNG()); console.log("SMOKE PASS"); fixture?.server.close(); app.quit(); }
}).catch(error => {
  if(appUpdateMode)console.log(JSON.stringify(updateCliFailure(error)));
  else if (agentMode) console.log(JSON.stringify({ ok: false, error: safeAgentError(error) }));
  else console.error("Startup or smoke test failed:", error.message);
  app.exit(1);
});
app.on("activate", () => { if (!smoke && window && !window.isDestroyed()) window.show(); });
let closing = false;
app.on("before-quit", event => { quitting = true; const owner = retainedOwner ?? client; if (!updateQuiesced && !closing && owner) { event.preventDefault(); closing = true; unsubscribe?.(); void owner.close().then(() => app.quit(), () => app.quit()); } });
app.on("window-all-closed", () => { if (quitting || process.platform !== "darwin") app.quit(); });
