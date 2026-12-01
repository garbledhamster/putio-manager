import { mkdir, writeFile } from "node:fs/promises";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { BrowserWindow } from "electron";
import { RemoteEngine } from "../remote/client";
import { validateAccountLink } from "../shared";
import { folderDeleteCount, libraryFixtureBytes, releaseWaitingFixture, submittedTransferParents } from "./smoke-fixture";
import { presentUserError } from "../messages/user-messages";

/** Exercises the real renderer and preload bridge against the isolated smoke fixture. */
export async function runUiScenario(window: BrowserWindow, remote: { url: string; token: string }, openMagnet: () => void): Promise<void> {
  if (window.isVisible()) throw new Error("Smoke window must remain hidden.");
  if (validateAccountLink("https://app.put.io/link?code=ABCD-1234") !== "https://app.put.io/link?code=ABCD-1234") throw new Error("Valid account link was rejected.");
  for (const url of ["https://evil.example/link?code=ABCD", "https://user@app.put.io/link?code=ABCD", "https://app.put.io/link?code=ABCD#other", "https://app.put.io/link?code=ABCD&next=other", "https://app.put.io/link?code=ABCD&code=EFGH", "http://app.put.io/link?code=ABCD"]) {
    let rejected = false;
    try { validateAccountLink(url); } catch { rejected = true; }
    if (!rejected) throw new Error("Unsafe account link was accepted.");
  }
  let fixtureStage = "scenario";
  const contextEvidence = async (): Promise<Record<string, number | boolean>> => {
    try {
      const raw = await window.webContents.executeJavaScript(`(() => { const p=window.__contextSmoke ?? {}; const row=p.view==='downloads'?[...document.querySelectorAll('[data-job-id]')].find(row=>row.dataset.jobId===p.owner):document.querySelector('[data-file-id="'+(p.owner===2?'2':'0')+'"]'); return {width:innerWidth,height:innerHeight,opened:p.opened,menu:!!document.querySelector('.context-menu'),manage:!!document.querySelector('.context-menu [data-group="Manage"]'),recovery:!!document.querySelector('.context-menu [data-group="Recovery"]'),ownerPresent:!!row,ownerSelected:!!row?.classList.contains('selected'),ownerWaiting:p.view==='downloads'&&!!row?.querySelector('.download-status')?.textContent.includes('Waiting'),resizes:p.resizes ?? 0,outsidePointers:p.outsidePointers ?? 0,resizesSinceOpen:(p.resizes ?? 0)-(p.beforeResizes ?? 0),outsideSinceOpen:(p.outsidePointers ?? 0)-(p.beforeOutside ?? 0)}; })()`);
      const safe: Record<string, number | boolean> = {};
      for (const key of ["width", "height", "resizes", "outsidePointers", "resizesSinceOpen", "outsideSinceOpen"])
        if (typeof raw?.[key] === "number" && Number.isFinite(raw[key]) && raw[key] >= 0 && raw[key] <= 100000) safe[key] = raw[key];
      for (const key of ["opened", "menu", "manage", "recovery", "ownerPresent", "ownerSelected", "ownerWaiting"]) if (typeof raw?.[key] === "boolean") safe[key] = raw[key];
      return safe;
    } catch { return {}; }
  };
  const evaluate = async <T>(expression: string): Promise<T> => {
    const caller = new Error().stack?.split("\n").find(line => /at (?:async )?runUiScenario /.test(line));
    const line = Number(/ui-scenario\.(?:js|ts):(\d+):/.exec(caller ?? "")?.[1] ?? 0);
    try { return await window.webContents.executeJavaScript(expression) as T; }
    catch {
      const expressionHash = createHash("sha256").update(expression).digest("hex").slice(0, 12);
      throw new Error(`UI smoke script failed: stage=${fixtureStage}; callerLine=${line}; expressionHash=${expressionHash}; state=${JSON.stringify(await contextEvidence())}`);
    }
  };
  const waitFor = async (
    expression: string,
    description: string,
  ): Promise<void> => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (await evaluate<boolean>(expression)) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    if (description.includes(".context-menu")) throw new Error(`UI smoke context menu timed out: stage=${fixtureStage}; state=${JSON.stringify(await contextEvidence())}`);
    const error = await evaluate<string>(
      "document.querySelector('#notice')?.textContent || ''",
    );
    throw new Error(
      `UI smoke timed out waiting for ${description}. Notice: ${error}`,
    );
  };
  const resizeContextViewport = async (width: number, height: number): Promise<void> => {
    window.setSize(width, height);
    const deadline = Date.now() + 15000;
    while (true) {
      const bounds = window.getBounds();
      // Native scaling can round requested window dimensions by two logical pixels.
      if (Math.abs(bounds.width - width) <= 2 && Math.abs(bounds.height - height) <= 2) break;
      if (Date.now() >= deadline) throw new Error(`UI smoke native resize timed out: stage=${fixtureStage}; requested=${width}x${height}; observed=${bounds.width}x${bounds.height}`);
      await new Promise<void>(resolve => setTimeout(resolve, 100));
    }
    const [contentWidth, contentHeight] = window.getContentSize();
    await waitFor(`Math.abs(innerWidth - ${contentWidth}) <= 2 && Math.abs(innerHeight - ${contentHeight}) <= 2`, "renderer viewport matches native content bounds");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))"), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`UI smoke frame settlement timed out: stage=${fixtureStage}`)), 15000); })]); }
    finally { if (timer) clearTimeout(timer); }
  };
  const click = async (selector: string): Promise<void> => {
    await waitFor(
      `Boolean(document.querySelector(${JSON.stringify(selector)}) && !document.querySelector(${JSON.stringify(selector)}).disabled)`,
      selector,
    );
    await evaluate(
      `document.querySelector(${JSON.stringify(selector)}).click()`,
    );
  };
  const input = async (selector: string, value: string): Promise<void> => {
    await waitFor(
      `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
      selector,
    );
    await evaluate(
      `(() => { const input = document.querySelector(${JSON.stringify(selector)}); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input', { bubbles: true })); })()`,
    );
  };
  const evidenceArg = process.argv.find(value => value.startsWith("--evidence-dir="));
  const evidenceDir = evidenceArg?.slice("--evidence-dir=".length);
  if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
  const capture = async (name: string, jobId?: string, expectedStatus?: string): Promise<void> => {
    if (evidenceDir) {
      await evaluate("Promise.race([document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))), new Promise(resolve => setTimeout(resolve, 1000))])");
      window.webContents.invalidate();
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (evidenceDir && jobId) {
      const visible = await evaluate<boolean>(`(() => {
        const row = document.querySelector(${JSON.stringify(`[data-job-id="${jobId}"]`)}); const main = document.querySelector('main');
        if (!row || !main) return false;
        row.scrollIntoView({block: 'center'});
        const gap = row.getBoundingClientRect().bottom - main.getBoundingClientRect().bottom + 12;
        if (gap > 0) main.scrollTop += gap;
        const current = document.querySelector(${JSON.stringify(`[data-job-id="${jobId}"]`)});
        return !!current && current.getBoundingClientRect().bottom <= main.getBoundingClientRect().bottom - 12;
      })()`);
      if (!visible) throw new Error(`${name}: selected recovery row is clipped.`);
      await evaluate("Promise.race([new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))), new Promise(resolve => setTimeout(resolve, 1000))])");
      const expected = expectedStatus ?? (name.includes("recovering") ? "Recovering" : "Waiting");
      const selected = await evaluate<boolean>(`(() => { const row = document.querySelector(${JSON.stringify(`[data-job-id="${jobId}"]`)}); return !!row && row.classList.contains('selected') && row.querySelector('.download-status')?.textContent.includes(${JSON.stringify(expected)}); })()`);
      if (!selected) throw new Error(`${name}: selected row or status changed before capture.`);
      window.webContents.invalidate();
    }
    if (evidenceDir) await writeFile(path.join(evidenceDir, `${name}.png`), (await window.webContents.capturePage()).toPNG());
  };
  // Numbered public illustrations use this real hidden renderer and synthetic services.
  // Run the fixture with a generic isolated temporary root to avoid private path text.
  const documentationCapture = async (name: string, captureHeight = 820): Promise<void> => {
    if (!evidenceDir) return;
    const [width, height] = window.getSize();
    window.setSize(1080, captureHeight);
    await capture(name);
    window.setSize(width, height);
    await new Promise(resolve => setTimeout(resolve, 250));
  };
  const checkLayout = async (description: string): Promise<void> => {
    const okay = await evaluate<boolean>(`(() => {
      const nav = document.querySelector('#navigation');
      const current = nav?.querySelector('[aria-current="page"]');
      return document.documentElement.scrollWidth <= innerWidth + 1 && document.body.scrollWidth <= innerWidth + 1
        && !!current && nav.querySelectorAll('[aria-current="page"]').length === 1
        && [...nav.querySelectorAll('button')].every(b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth + 1; });
    })()`);
    if (!okay) throw new Error(`${description}: navigation or horizontal layout failed.`);
  };
  const checkMasks = async (): Promise<void> => {
    const loaded = await evaluate<boolean>(`(async () => {
      const rules = [...document.styleSheets].flatMap(sheet => [...sheet.cssRules]);
      const urls = [...new Set(rules.map(rule => rule.style?.maskImage).filter(value => value && value !== 'none'))];
      if (!urls.length || location.protocol !== 'file:') return false;
      return (await Promise.all(urls.map(value => new Promise(resolve => {
        const image = new Image(); image.onload = () => resolve(image.naturalWidth > 0); image.onerror = () => resolve(false);
        image.src = value.slice(5, -2);
      })))).every(Boolean);
    })()`);
    if (!loaded) throw new Error("A local Heroicons SVG did not decode from its file URL.");
    await evaluate(`(() => { const test = document.createElement('div'); test.id = 'mask-fixture'; test.style.cssText = 'position:fixed;z-index:99999;left:0;top:0;width:48px;height:48px;background:white'; const icon = document.createElement('span'); icon.className = 'ui-icon ui-icon--folder'; icon.style.cssText = 'display:block;width:48px;height:48px;color:rgb(255,0,0)'; test.append(icon); document.body.append(test); })()`);
    let red = 0;
    let lastCaptureFailure = "";
    for (let attempt = 0; attempt < 5 && red < 10; attempt++) {
      await evaluate("Promise.race([new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))), new Promise(resolve => setTimeout(resolve, 1000))])");
      window.webContents.invalidate();
      await new Promise(resolve => setTimeout(resolve, 200));
      let bitmap: Buffer;
      try {
        bitmap = (await window.webContents.capturePage({ x: 0, y: 0, width: 48, height: 48 })).toBitmap();
      } catch (error) {
        // Xvfb can have no capturable compositor surface during the first paint.
        // Retry that capture within the existing bounded repaint loop, never the assertion.
        if (!(error instanceof Error) || error.message !== "UnknownVizError") throw error;
        lastCaptureFailure = error.message;
        continue;
      }
      red = 0;
      for (let i = 0; i < bitmap.length; i += 4) if (bitmap[i + 2] > 220 && bitmap[i + 1] < 60 && bitmap[i] < 60) red++;
    }
    await evaluate("document.querySelector('#mask-fixture').remove()");
    console.log(`Local SVG mask rendered: ${red} red pixels.`);
    if (red < 10 || red > 2100) throw new Error(`Heroicons mask did not visibly render (${red} red pixels).${lastCaptureFailure ? ` Last capture failure: ${lastCaptureFailure}.` : ""}`);
  };
  await waitFor(
    "Boolean(window.putio && document.querySelector('#nav-settings') && document.querySelector('#settings-tab-connections'))",
    "startup state",
  );
  if (process.argv.includes("--existing-media-only")) {
    await click("#settings-tab-about");
    await waitFor("window.putio.getBuildIdentity().then(i => document.querySelector('#build-identity')?.textContent.includes(i.build) && document.querySelector('#build-identity')?.textContent.includes(i.edition))", "About identifies the running build");
    const identity = await evaluate<{product: string; version: string; edition: string; build: string}>("window.putio.getBuildIdentity()");
    const title = window.getTitle();
    if (![identity.product, identity.version, identity.edition, identity.build].every(part => title.includes(part))) throw new Error("The native title must identify the open desktop build.");
    const other = new RemoteEngine(remote);
    const runExisting = async (label: string) => {
      fixtureStage = `existing-media-${label}`;
      const root = await fs.realpath(await evaluate<string>("window.putio.getState().then(s => s.settings.downloadDirectory)"));
      const video = path.join(root, "Harbor.Signal.2024.mkv");
      const episode = path.join(root, "unusual-episode.mkv");
      const rename = path.join(root, "rename-only.mkv");
      const combined = path.join(root, "Harbor.Signal.2024.WEB.mkv");
      const occupied = path.join(root, "occupied.mkv");
      const neighbor = path.join(root, "neighbor.txt");
      await writeFile(video, "generated video fixture");
      await writeFile(episode, "generated episode fixture");
      await writeFile(rename, "generated rename fixture");
      await writeFile(combined, "generated combined fixture");
      await writeFile(occupied, "occupied target fixture");
      await writeFile(neighbor, "unchanged neighbor");
      if (await evaluate<boolean>("window.putio.getState().then(s => s.hasToken || s.jobs.length > 0)")) throw new Error("Existing-media fixture must start signed out with zero history.");
      await click("#nav-settings"); await click("#settings-tab-connections");
      await input("#media-tmdb-token", "generated-rejected-credential");
      fixtureStage = `provider-${label}-save-rejected`;
      await click("#media-save-providers");
      await waitFor("window.putio.getState().then(s => s.mediaProviders?.metadata && !document.querySelector('#media-save-providers')?.disabled && !document.querySelector('#media-tmdb-token')?.value)", `saved rejected credential on ${label}`);
      await click("#provider-check-tmdb");
      await waitFor("document.querySelector('#provider-check-tmdb')?.textContent.includes('Retry')", "rejected credential can be repaired");
      await input("#media-tmdb-token", "generated-metadata-key");
      await input("#media-open-subtitles-key", "generated-subtitles-key");
      fixtureStage = `provider-${label}-save-valid`;
      await click("#media-save-providers");
      await waitFor("window.putio.getState().then(s => s.mediaProviders?.metadata && s.mediaProviders?.subtitles && !document.querySelector('#media-save-providers')?.disabled && !document.querySelector('#media-tmdb-token')?.value && !document.querySelector('#media-open-subtitles-key')?.value)", `saved valid credentials on ${label}`);
      for (const provider of ["tmdb", "openSubtitles"]) {
        fixtureStage = `provider-${label}-${provider}-check`;
        await click(`#provider-check-${provider}`);
        await waitFor(`document.querySelector('#provider-check-${provider}')?.parentElement.textContent.includes('Live verified')`, `${provider} saved connection successfully checked on ${label}`);
      }
      fixtureStage = `existing-media-${label}`;
      const before = await evaluate<string>("window.putio.getState().then(s => JSON.stringify({settings:s.settings, rules:s.rules, jobs:s.jobs}))");
      await click("#nav-media-manager");
      await click("#existing-refresh");
      await waitFor("Boolean(document.querySelector('[data-existing-path=\"Harbor.Signal.2024.WEB.mkv\"]'))", "refreshed generated media listing");
      for (const width of [340, 390, 1100]) {
        await resizeContextViewport(width, 700);
        await waitFor("document.documentElement.scrollWidth <= innerWidth + 1", "media manager fits viewport");
      }
      await click('[data-existing-path="Harbor.Signal.2024.mkv"]');
      await waitFor("document.querySelector('#existing-identity option[value=\"0\"]')", "generated movie match");
      await evaluate("(() => { const s = document.querySelector('#existing-identity'); s.value='0'; s.dispatchEvent(new Event('change', {bubbles:true})); })()");
      await click("#existing-metadata");
      await click("#existing-preview");
      await waitFor("document.querySelector('#existing-apply') && !document.querySelector('#existing-apply').disabled", "metadata preview");
      for (const width of [340, 390, 1100]) {
        await resizeContextViewport(width, 700);
        await evaluate("(() => { const main = document.querySelector('main'); const preview = document.querySelector('.existing-preview'); main.style.paddingBottom = '800px'; main.scrollTop += preview.getBoundingClientRect().top - main.getBoundingClientRect().top; })()");
        await waitFor("document.documentElement.scrollWidth <= innerWidth + 1 && !!document.querySelector('.existing-preview #existing-apply')", "active preview fits viewport");
        await capture(`existing-${label}-preview-${width}`);
      }
      await evaluate("document.querySelector('main').style.paddingBottom = ''");
      await click("#existing-apply");
      await waitFor("document.querySelector('.existing-recovery')?.textContent.includes('complete')", "metadata operation receipt");
      if (!await evaluate<boolean>("document.querySelector('.existing-result')?.textContent.includes('Harbor.Signal.2024.mkv') && document.querySelector('.existing-result')?.textContent.includes('Harbor.Signal.2024.nfo')")) throw new Error("Result did not show the published paths.");
      const nfo = await fs.readFile(path.join(root, "Harbor.Signal.2024.nfo"), "utf8");
      if (!nfo.includes("833900") || await fs.readFile(video, "utf8") !== "generated video fixture" || await fs.readFile(neighbor, "utf8") !== "unchanged neighbor") throw new Error("Metadata publication changed unexpected fixture files or missed identity.");
      await click("#existing-recover");
      await waitFor("document.querySelector('.existing-recovery')?.textContent.includes('complete')", "receipt reconciled");
      await click("#existing-dismiss");
      await click("#existing-cancel");
      await click('[data-existing-path="Harbor.Signal.2024.mkv"]');
      await waitFor("document.querySelector('#existing-identity option[value=\"0\"]')", "subtitle identity");
      await evaluate("(() => { const s = document.querySelector('#existing-identity'); s.value='0'; s.dispatchEvent(new Event('change', {bubbles:true})); })()");
      await click("#existing-language-en"); await click("#existing-preview");
      await waitFor("document.querySelector('#existing-apply') && !document.querySelector('#existing-apply').disabled", "subtitle-only preview");
      await click("#existing-apply");
      await waitFor("document.querySelector('.existing-recovery')?.textContent.includes('en:')", "subtitle result");
      if (!await evaluate<boolean>("document.querySelector('.existing-recovery')?.textContent.includes('en: partial')")) throw new Error(`Generated subtitle failed: ${await evaluate<string>("document.querySelector('.existing-recovery')?.textContent || ''")}`);
      const subtitle = await fs.readFile(path.join(root, "Harbor.Signal.2024.en.os-411.srt"), "utf8");
      if (!subtitle.includes("Generated subtitle")) throw new Error("Generated subtitle was not published.");
      if (!await evaluate<boolean>("document.querySelector('.existing-result')?.textContent.includes('Some subtitles need attention')")) throw new Error("Partial subtitles were presented as an unqualified completion.");
      await click("#existing-retry");
      await waitFor("document.querySelector('.existing-recovery')?.textContent.includes('en: partial')", "partial subtitle retry");
      if (await fs.readFile(path.join(root, "Harbor.Signal.2024.en.os-411.srt"), "utf8") !== subtitle) throw new Error("Subtitle retry changed an existing result.");
      await click("#existing-dismiss");
      await click("#existing-cancel");
      await click('[data-existing-path="Harbor.Signal.2024.WEB.mkv"]');
      await waitFor("document.querySelector('#existing-identity option[value=\"0\"]')", "combined identity");
      await evaluate("(() => { const s = document.querySelector('#existing-identity'); s.value='0'; s.dispatchEvent(new Event('change', {bubbles:true})); })()");
      await input("#existing-destination", "Combined Signal.mkv");
      await click("#existing-metadata"); await click("#existing-language-en"); await click("#existing-preview");
      await waitFor("document.querySelector('#existing-apply') && !document.querySelector('#existing-apply').disabled", "combined preview");
      await click("#existing-cancel");
      if (!await evaluate<boolean>("document.activeElement?.dataset.existingPath === 'Harbor.Signal.2024.WEB.mkv'")) throw new Error("Cancel did not return focus to the selected video.");
      if (await fs.readFile(combined, "utf8") !== "generated combined fixture") throw new Error("Cancel changed the selected video.");
      try { await fs.stat(path.join(root, "Combined Signal.mkv")); throw new Error("Cancel published a destination."); } catch (error: any) { if (error.code !== "ENOENT") throw error; }
      await click('[data-existing-path="Harbor.Signal.2024.WEB.mkv"]');
      await waitFor("document.querySelector('#existing-identity option[value=\"0\"]')", "combined identity again");
      await evaluate("(() => { const s = document.querySelector('#existing-identity'); s.value='0'; s.dispatchEvent(new Event('change', {bubbles:true})); })()");
      await input("#existing-destination", "Combined Signal.mkv"); await click("#existing-metadata"); await click("#existing-language-en"); await click("#existing-preview");
      await waitFor("document.querySelector('#existing-apply') && !document.querySelector('#existing-apply').disabled", "combined edit ready");
      await click("#existing-apply"); await waitFor("document.querySelector('.existing-result')?.textContent.includes('en:')", "combined result");
      if (await fs.readFile(path.join(root, "Combined Signal.mkv"), "utf8") !== "generated combined fixture" || !(await fs.readFile(path.join(root, "Combined Signal.nfo"), "utf8")).includes("833900") || !(await fs.readFile(path.join(root, "Combined Signal.en.os-411.srt"), "utf8")).includes("Generated subtitle")) throw new Error("Combined edit did not publish expected generated files.");
      await click("#existing-dismiss"); await click("#existing-cancel");
      await click('[data-existing-path="unusual-episode.mkv"]');
      await input("#existing-query", "Signal Station");
      await evaluate("(() => { const s = document.querySelector('#existing-kind'); s.value='episode'; s.dispatchEvent(new Event('change', {bubbles:true})); })()");
      await input("#existing-season", "1"); await input("#existing-episode", "2"); await click("#existing-lookup");
      await waitFor("document.querySelector('#existing-identity option[value=\"0\"]')", "explicit episode match");
      await evaluate("(() => { const s = document.querySelector('#existing-identity'); s.value='0'; s.dispatchEvent(new Event('change', {bubbles:true})); })()");
      await click("#existing-metadata"); await click("#existing-preview");
      await waitFor("document.querySelector('#existing-apply') && !document.querySelector('#existing-apply').disabled", "episode metadata preview");
      await click("#existing-apply");
      await waitFor("document.querySelector('.existing-recovery')?.textContent.includes('complete')", "episode metadata receipt");
      const episodeNfo = await fs.readFile(path.join(root, "unusual-episode.nfo"), "utf8");
      if (!episodeNfo.includes("Signal Station") || !episodeNfo.includes("<episode>2</episode>")) throw new Error("Episode identity was not published.");
      await click("#existing-dismiss");
      await click("#existing-cancel");
      await click('[data-existing-path="rename-only.mkv"]');
      await input("#existing-destination", "occupied.mkv"); await click("#existing-preview");
      await waitFor("document.querySelector('#existing-apply')?.disabled && document.querySelector('.existing-preview')?.textContent.includes('occupied.mkv')", "conflicting target blocked");
      if (await fs.readFile(occupied, "utf8") !== "occupied target fixture" || await fs.readFile(rename, "utf8") !== "generated rename fixture") throw new Error("Conflict changed existing files.");
      await input("#existing-destination", "renamed.mkv"); await click("#existing-preview");
      await waitFor("document.querySelector('#existing-apply') && !document.querySelector('#existing-apply').disabled", "offline rename preview");
      await click("#existing-apply"); await waitFor("document.querySelector('.existing-recovery')?.textContent.includes('complete')", "rename receipt");
      if (await fs.readFile(path.join(root, "renamed.mkv"), "utf8") !== "generated rename fixture") throw new Error("Rename changed video bytes.");
      await click("#existing-cancel");
      if (await evaluate<boolean>("window.putio.getState().then(s => s.hasToken || s.jobs.length > 0)")) throw new Error("Existing-media action changed account or download history.");
      const after = await evaluate<string>("window.putio.getState().then(s => JSON.stringify({settings:s.settings, rules:s.rules, jobs:s.jobs}))");
      if (before !== after) throw new Error("Existing-media actions changed Downloader settings, rules, or queue.");
    };
    try {
      await runExisting("local");
      await other.execute("selectDownloadRoot", ["fixture"]);
      await evaluate(`window.putio.configureRemote(${JSON.stringify({ ...remote, label: "Generated Remote" })})`);
      await evaluate("window.putio.selectEngine('remote')");
      await waitFor("document.querySelector('#engine-status')?.textContent.includes('Remote · Online')", "authenticated Remote engine");
      await runExisting("remote");
    } finally { await other.close(); }
    return;
  }
  const exerciseMediaEditor = async () => {
    fixtureStage = "media-editor";
    await evaluate("window.putio.downloadFile('15', {deleteAfterDownload:false})");
    await waitFor(`window.putio.getState().then(s => s.jobs.some(j => j.fileId === '15' && j.status === 'completed' && j.verification === 'verified' && j.mediaEligible))`, "generated video verified");
    const mediaJob = await evaluate<string>(`window.putio.getState().then(s => s.jobs.find(j => j.fileId === '15').id)`);
    await click("#nav-transfers");
    await click("#transfers-refresh");
    await click('[data-transfer-id="16"]');
    await click("#transfers-media");
    await waitFor(`document.querySelector('#dialog')?.open && document.querySelector('#dialog-title')?.textContent === 'Edit media'`, "Transfer opens verified media editor");
    if (!await evaluate<boolean>(`document.querySelector('#dialog-match') === null && document.querySelector('#dialog-media-match')?.value === 'keep' && document.querySelector('#dialog-fields')?.textContent.includes('Configure a metadata provider')`)) throw new Error("No-provider editor must offer review and a setup hint.");
    await click("#dialog-cancel");
    await waitFor(`!document.querySelector('#dialog')?.open && document.querySelector('[data-job-id="${mediaJob}"]')?.classList.contains('selected')`, "Transfer selects its verified Download");
    await click("#downloads-edit-media");
    await waitFor(`document.querySelector('#dialog')?.open && !!document.querySelector('#dialog-media-match')`, "Downloads media editor");
    await evaluate(`(() => { const select = document.querySelector('#dialog-media-match'); select.value = 'rename'; select.dispatchEvent(new Event('change', {bubbles:true})); })()`);
    await input("#dialog-media-filename", "Reviewed/Harbor Signal.mkv");
    await evaluate(`document.querySelector('#dialog-media-filename').dispatchEvent(new Event('change', {bubbles:true}))`);
    if (!await evaluate<boolean>(`document.querySelector('#dialog-media-filename').value === 'Reviewed/Harbor Signal.mkv'`)) throw new Error("The edited media destination did not persist in the dialog.");
    await click("#dialog-submit");
    await waitFor(`window.putio.getState().then(s => s.jobs.some(j => j.id === ${JSON.stringify(mediaJob)} && j.destination.endsWith('Harbor Signal.mkv') && j.media?.status === 'ready'))`, "manual media rename saved");
    fixtureStage = "scenario";
  };
  const exerciseLiveLibraryCheck = async (label: string) => {
    fixtureStage = `library-check-${label}`;
    const root = await fs.realpath(await evaluate<string>("window.putio.getState().then(s => s.settings.downloadDirectory)"));
    const movies = path.join(root, "Movies");
    const existing = path.join(movies, "Library Signal (2024) - WEB-DL.mkv");
    await mkdir(movies, { recursive: true });
    await writeFile(existing, libraryFixtureBytes);
    const openDirectory = fs.opendir;
    const openFile = fs.open;
    let releaseDirectory!: () => void;
    let releaseFile!: () => void;
    const directoryGate = new Promise<void>(resolve => { releaseDirectory = resolve; });
    const fileGate = new Promise<void>(resolve => { releaseFile = resolve; });
    let reading = false;
    fs.opendir = async (directory, options) => {
      if (directory === movies) { reading = true; await directoryGate; }
      return openDirectory(directory, options);
    };
    fs.open = async (file, flags, permissions) => {
      if (file === existing) await fileGate;
      return openFile(file, flags, permissions);
    };
    try {
      await click("#nav-files");
      await click("#files-refresh");
      await click('[data-file-id="17"]');
      await click("#files-download");
      await click("#dialog-version-protection");
      await evaluate("document.querySelector('#dialog-deletion').value = 'false'");
      await click("#dialog-submit");
      await click("#nav-downloads");
      await waitFor("document.querySelector('#library-check')?.textContent.includes('Checking library folders')", "live library check");
      const waitUntil = Date.now() + 10000;
      while (!reading && Date.now() < waitUntil) await new Promise(resolve => setTimeout(resolve, 30));
      if (!reading) throw new Error("The library folder was not opened during the live check.");
      await waitFor("document.querySelector('#library-check')?.textContent.includes('Checking library folders') && !document.querySelector('#downloads-table')?.textContent.includes('Library.Signal.2024.1080p.mkv')", "live check before a result exists");
      await capture(`library-check-${label}-running`);
      releaseDirectory();
      await waitFor(`(() => {
        const status = document.querySelector('#library-check')?.textContent ?? '';
        return status.includes('Comparing possible matches') && status.includes('1 possible match') &&
          !document.querySelector('#downloads-table')?.textContent.includes('Library.Signal.2024.1080p.mkv');
      })()`, "live comparison count before the file read completes");
      await capture(`library-check-${label}-comparing`);
    } finally {
      fs.opendir = openDirectory;
      fs.open = openFile;
      releaseDirectory();
      releaseFile();
    }
    await waitFor("document.querySelector('#library-check')?.textContent.includes('Found a verified copy') && document.querySelector('#downloads-table')?.textContent.includes('Already downloaded')", "visible duplicate outcome");
    await capture(`library-check-${label}-found`);
  };
  const inlineActionAligned = (field: string, action: string) =>
    `(() => {
      const field = document.querySelector(${JSON.stringify(field)})?.getBoundingClientRect();
      const action = document.querySelector(${JSON.stringify(action)})?.getBoundingClientRect();
      return !!field && !!action && field.width > 0 && action.width > 0 &&
        Math.abs(action.top - field.top) <= 1 && Math.abs(action.bottom - field.bottom) <= 1 && action.left >= field.right + 6;
    })()`;
  const providerActionsAligned = `(() => {
    const rect = id => document.querySelector(id)?.getBoundingClientRect();
    const rows = [
      [rect('#media-tmdb-token'), rect('#media-get-key-tmdb'), rect('#provider-clear-tmdb')],
      [rect('#media-open-subtitles-key'), rect('#media-get-key-openSubtitles'), rect('#provider-clear-openSubtitles')],
    ];
    return rows.every(([f, a, c]) => f && a && c && [a, c].every(b => Math.abs(b.top-f.top)<=1 && Math.abs(b.bottom-f.bottom)<=1) && a.left>=f.right+6 && c.left>=a.right+6 && c.right<=innerWidth) &&
      rows[0].every((r, i) => Math.abs(r.left-rows[1][i].left)<=1 && Math.abs(r.right-rows[1][i].right)<=1);
  })()`;
  if (process.argv.includes("--media-only")) {
    fixtureStage = "media-packaged-setup";
    await click("#advanced-token summary");
    await input("#settings-token", "fixture-token");
    await click("#settings-save");
    await waitFor("document.querySelector('#connection-status')?.textContent.includes('Connected')", "generated account");
    await click("#primary-files");
    await click("#files-refresh");
    await click('[data-file-id="1"]');
    await click("#files-rule");
    await waitFor("document.querySelector('#dialog')?.open && !document.querySelector('#dialog-media-enabled')?.checked", "opt-in rule form");
    await click("#dialog-media-enabled");
    await click("#dialog-version-protection");
    await click("#dialog-fields details summary");
    await click("#dialog-media-languages-en");
    await click("#dialog-media-languages-es");
    await input("#dialog-extensions", "bin");
    await click("#dialog-submit");
    await click("#nav-rules");
    await click("#rules-table tbody tr");
    await click("#rules-edit");
    await waitFor("document.querySelector('#dialog-media-enabled')?.checked && document.querySelector('#dialog-media-languages-en')?.checked && document.querySelector('#dialog-media-languages-es')?.checked && document.querySelector('#dialog-version-protection')?.checked", "saved media and version settings in Auto Downloads");
    await click("#dialog-cancel");
    await waitFor("!document.querySelector('#dialog')?.open", "rule editor closed");
    await exerciseLiveLibraryCheck("local");
    await exerciseMediaEditor();
    await click("#nav-settings");
    await click("#settings-tab-local");
    if (!await evaluate<boolean>(inlineActionAligned("#settings-directory", "#settings-browse")) ||
        !await evaluate<boolean>(inlineActionAligned("#settings-staging-directory", "#settings-staging-browse"))) throw new Error("A Browse action does not align with its directory field.");
    await evaluate("document.querySelector('#settings-directory').scrollIntoView({block:'start'})");
    await capture("local-directory-actions");
    await click("#settings-tab-connections");
    if (!await evaluate<boolean>(providerActionsAligned)) throw new Error("The provider key buttons do not align with their fields.");
    await evaluate("document.querySelector('#media-provider-settings').scrollIntoView({block:'start'})");
    await capture("local-provider-settings");
    await click("#media-get-key-tmdb");
    await click("#media-get-key-openSubtitles");
    if (!await evaluate<boolean>("document.querySelector('#media-tmdb-token')?.type === 'password' && document.querySelector('#media-open-subtitles-key')?.type === 'password'")) throw new Error("Provider fields are not masked.");
    await input("#media-tmdb-token", "fixture-media");
    await input("#media-open-subtitles-key", "fixture-local-subtitle-key");
    await click("#media-save-providers");
    await waitFor("window.putio.getState().then(s => s.mediaProviders?.metadata && s.mediaProviders?.subtitles && !/fixture-media|fixture-local-subtitle-key/.test(JSON.stringify(s)))", "Local provider readiness without credential values");
    await waitFor("!document.querySelector('#media-tmdb-token')?.value && !document.querySelector('#media-open-subtitles-key')?.value", "Local provider fields reset after save");
    await click("#primary-files");
    await click("#nav-downloads");
    const id = await evaluate<string>("window.putio.getState().then(s => s.jobs.find(j => j.fileId === '15').id)");
    await click(`[data-job-id="${id}"]`);
    await click("#downloads-edit-media");
    await waitFor("document.querySelector('#dialog-media-match')?.value === '0' && document.querySelector('#dialog-fields')?.textContent.includes('TMDB movie 833900')", "matched preview and Jellyfin destination");
    if (!await evaluate<boolean>(`document.querySelector('#dialog-media-filename').value.includes('Harbor Signal')`)) throw new Error("The matched destination was not suggested.");
    await input("#dialog-media-filename", "Curated/Harbor Signal 2024.mkv");
    if (!await evaluate<boolean>(`document.querySelector('#dialog-media-filename-detail')?.textContent.includes('Curated') && document.querySelector('#dialog-media-filename-detail')?.textContent.includes('Harbor Signal 2024.mkv')`)) throw new Error("The destination preview did not follow the edited path.");
    if (!await evaluate<boolean>(`(() => {
      const dialog = document.querySelector('#dialog').getBoundingClientRect();
      return ['#dialog-cancel', '#dialog-submit'].every(id => {
        const action = document.querySelector(id).getBoundingClientRect();
        return action.top >= dialog.top && action.bottom <= dialog.bottom - 4 && action.bottom <= innerHeight;
      });
    })()`)) throw new Error("The media editor footer is clipped at the default size.");
    await resizeContextViewport(640, 560);
    await waitFor(`(() => { const d = document.querySelector("#dialog"); const r = d.getBoundingClientRect(); const f = document.querySelector("#dialog-submit").getBoundingClientRect(); document.querySelector("#dialog-media-match").focus(); return d.open && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && f.bottom <= r.bottom && document.activeElement.id === "dialog-media-match"; })()`, "narrow media editor and keyboard focus");
    await capture("media-editor-narrow");
    await resizeContextViewport(892, 510);
    await waitFor(`(() => {
      const dialog = document.querySelector('#dialog');
      const footer = dialog.querySelector('footer').getBoundingClientRect();
      return dialog.open && footer.bottom <= dialog.getBoundingClientRect().bottom - 4;
    })()`, "visible media editor footer after restoring the default window size");
    await capture("media-editor-default");
    await click("#dialog-submit");
    await waitFor("window.putio.getState().then(s => s.jobs.some(j => j.fileId === '15' && j.media?.identity?.tmdbId === 833900 && j.media?.status === 'ready'))", "confirmed media match");
    const destination = await evaluate<string>("window.putio.getState().then(s => s.jobs.find(j => j.fileId === '15').destination)");
    if (!destination.endsWith(path.join("Curated", "Harbor Signal 2024.mkv"))) throw new Error("The edited media destination was not saved.");
    const nfo = await fs.readFile(destination.replace(/\.mkv$/, ".nfo"), "utf8");
    if (!nfo.includes("<title>Harbor Signal</title>")) throw new Error("Generated movie NFO is missing the title.");

    fixtureStage = "media-clear-lists";
    await resizeContextViewport(640, 560);
    await click("#nav-transfers");
    await waitFor("document.querySelector('[data-transfer-id=\"16\"]')", "completed transfer row");
    await waitFor("!document.querySelector('#transfers-clear').disabled", "clear transfers available for a completed row");
    await capture("transfers-before-clear");
    await click("#transfers-clear");
    await waitFor("!document.querySelector('[data-transfer-id=\"16\"]') && document.querySelector('[data-transfer-id=\"3\"]')", "only completed transfer dismissed");
    await click("#transfers-refresh");
    await waitFor("!document.querySelector('[data-transfer-id=\"16\"]') && document.querySelector('[data-transfer-id=\"3\"]')", "transfer dismissal after refresh");
    await waitFor("document.querySelector('#transfers-clear').disabled && window.putio.listTransfers().then(rows => rows.some(row => row.id === '3' && row.status === 'DOWNLOADING'))", "active transfer stays visible after clearing");
    await capture("transfers-cleared");
    await click("#nav-downloads");
    await waitFor(`document.querySelector('[data-job-id="${id}"]')`, "download still visible after clearing transfers");
    await click("#downloads-clear");
    await waitFor(`!document.querySelector('[data-job-id="${id}"]')`, "completed download dismissed");
    if (!(await fs.stat(destination)).isFile()) throw new Error("Clearing the list removed a completed download.");
    await capture("downloads-cleared");

    fixtureStage = "media-remote-setup";
    const other = new RemoteEngine(remote);
    try {
      await other.execute("selectDownloadRoot", ["fixture"]);
      await evaluate(`window.putio.configureRemote(${JSON.stringify({ ...remote, label: "Generated Remote" })})`);
      await evaluate("window.putio.selectEngine('remote')");
      await waitFor("document.querySelector('#engine-status')?.textContent.includes('Remote · Online')", "authenticated Remote engine");
      await exerciseLiveLibraryCheck("remote");
      await click("#nav-settings");
      await click("#settings-tab-remote");
      if (!await evaluate<boolean>(inlineActionAligned("#settings-root", "#settings-use-root"))) throw new Error("A Remote settings action does not align with its field.");
      await click("#settings-tab-connections");
      if (!await evaluate<boolean>(providerActionsAligned)) throw new Error("Provider actions do not align with their fields.");
      await waitFor("window.putio.getState().then(s => !s.mediaProviders?.metadata && !s.mediaProviders?.subtitles && s.mediaCredentialsEditable)", "Remote credential fields start empty");
      await click("#media-get-key-tmdb");
      await click("#media-get-key-openSubtitles");
      await input("#media-tmdb-token", "fixture-remote-metadata-key");
      await input("#media-open-subtitles-key", "fixture-remote-subtitle-key");
      await click("#media-save-providers");
      await waitFor("window.putio.getState().then(s => s.mediaProviders?.metadata && s.mediaProviders?.subtitles && !/fixture-remote-(metadata|subtitle)-key/.test(JSON.stringify(s)))", "Remote provider readiness without credential values");
      await waitFor("[...document.querySelectorAll('#media-provider-settings p')].filter(p => p.textContent.includes('Saved')).length === 2", "visible provider readiness after save");
      await evaluate("document.querySelector('#media-provider-settings').scrollIntoView({block:'start'})");
      await capture("remote-provider-settings");
      for (const width of [340, 390]) {
      await resizeContextViewport(width, 680);
      await evaluate("document.querySelector('#media-provider-settings').scrollIntoView({block:'start'})");
      await waitFor(`(() => {
        const rows = [['#media-tmdb-token', '#media-get-key-tmdb', '#provider-clear-tmdb'], ['#media-open-subtitles-key', '#media-get-key-openSubtitles', '#provider-clear-openSubtitles']];
        const nav = [...document.querySelectorAll('#navigation > button')].map(b => b.getBoundingClientRect());
        return rows.every(([field, action, clear]) => {
          const f = document.querySelector(field).getBoundingClientRect();
          const a = document.querySelector(action).getBoundingClientRect();
          const c = document.querySelector(clear).getBoundingClientRect();
          return a.top >= f.bottom + 6 && c.top >= a.bottom + 6 && [a, c].every(b => Math.abs(b.left - f.left) <= 1 && Math.abs(b.right - f.right) <= 1 && b.right <= innerWidth);
        }) && nav.length === 3 && nav.every(b => b.top === nav[0].top && b.right <= innerWidth) && getComputedStyle(document.querySelector('#actions')).display === 'none';
      })()`, "provider actions stack under their own inputs at narrow width");
      await evaluate("document.querySelector('#media-get-key-openSubtitles').focus()");
      await waitFor("document.activeElement?.id === 'media-get-key-openSubtitles'", "keyboard focus on a narrow provider action");
      await capture(`remote-provider-settings-${width}`);
      }
    } finally { await other.close(); }
    return;
  }
  // Verify the file renderer exposes clipboard writing, then intercept all writes.
  const clipboardAvailable = await evaluate<boolean>("Boolean(navigator.clipboard && typeof navigator.clipboard.writeText === 'function')");
  if (!clipboardAvailable) throw new Error("Clipboard API is unavailable in the packaged renderer.");
  await evaluate(`(() => { window.__copySmoke = []; Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{writeText:async text => { window.__copySmoke.push(text); }}}); })()`);
  await new Promise(resolve => setTimeout(resolve, 1500));
  await checkMasks();
  await documentationCapture("01-setup");
  // Desktop updates are independent of the generated Remote/account fixture.
  // The smoke updater checks a fake release and fails verification before any
  // engine shutdown, installer handoff or application restart can be attempted.
  await click("#settings-tab-about");
  await click("#updates-check");
  await waitFor("Boolean(document.querySelector('#updates-install') && !document.querySelector('#updates-install').disabled)", "generated desktop update available");
  const updateFixture = await evaluate<any>("window.putio.getDesktopUpdateStatus()");
  if (updateFixture.phase !== "available" || !updateFixture.availableVersion) throw new Error("Smoke updater did not return a generated release.");
  const originalSnapshot = await evaluate<any>("window.putio.getState()");
  const offlineSnapshot = structuredClone(originalSnapshot);
  offlineSnapshot.target = {mode:"remote", label:"Generated unavailable server", status:"error"};
  window.webContents.send("state", offlineSnapshot);
  await waitFor("document.querySelector('#engine-status')?.textContent.includes('Remote · Unavailable')", "generated Remote offline status");
  if (!await evaluate<boolean>("Boolean(document.querySelector('#updates-check') && !document.querySelector('#updates-check').disabled && document.querySelector('#updates-install') && !document.querySelector('#settings-save'))")) throw new Error("Offline Remote disabled desktop updates or exposed settings saving.");
  await checkLayout("desktop updates while Remote offline");
  await documentationCapture("09-software-updates");
  window.setSize(640, 560); await new Promise(resolve => setTimeout(resolve, 250));
  await checkLayout("narrow desktop updates"); await capture("updates-narrow");
  window.setSize(892, 510); await new Promise(resolve => setTimeout(resolve, 250));
  await click("#updates-install");
  await waitFor("document.querySelector('#updates-message')?.textContent.includes('signature could not be verified')", "generated update verification rejection");
  if (!await evaluate<boolean>("document.querySelector('#updates-next-action')?.textContent.includes('Do not install this download') && document.querySelector('#updates-status')?.getAttribute('aria-live') === 'polite'")) throw new Error("Rejected update did not show a controlled next action and live status.");
  window.webContents.send("desktop-update-status", {...updateFixture, phase:"downloading", progressPercent:42, message:"PRIVATE_DIAGNOSTIC_SENTINEL /fixture/private-path", nextAction:"PRIVATE_DIAGNOSTIC_SENTINEL"});
  await waitFor("document.querySelector('#updates-progress')?.value === 42 && Boolean(document.querySelector('#updates-cancel'))", "generated download progress and Cancel");
  const safeUpdateCopy = await evaluate<boolean>("!document.querySelector('#settings-content').textContent.includes('PRIVATE_DIAGNOSTIC_SENTINEL') && !document.querySelector('#settings-content').textContent.includes('/fixture/private-path')");
  if (!safeUpdateCopy) throw new Error("Updater displayed raw diagnostics.");
  await click("#updates-cancel");
  await waitFor("document.querySelector('#updates-message')?.textContent.includes('cancelled') && !document.querySelector('#updates-cancel')", "generated update cancellation");
  for (const phase of ["preparing", "installing"] as const) {
    window.webContents.send("desktop-update-status", {...updateFixture, phase, progressPercent:100});
    await waitFor("Boolean(document.querySelector('#updates-check')?.disabled) && !document.querySelector('#updates-cancel') && !document.querySelector('#updates-install')", `no cancellation during ${phase}`);
  }
  window.webContents.send("desktop-update-status", await evaluate("window.putio.getDesktopUpdateStatus()"));
  window.webContents.send("state", originalSnapshot);
  if (window.isVisible()) throw new Error("Smoke window must remain hidden.");
  await click("#primary-files");
  await checkLayout("default Files");
  await capture("files-default");
  await click("#nav-settings");
  await click("#settings-tab-connections");
  await waitFor(
    "document.querySelector('#connection-status')?.textContent.includes('Not connected')",
    "initial token status",
  );
  const copiedConnection = await evaluate<boolean>(`(async () => { const box=document.querySelector('#connection-status'); const expected=box.querySelector('.message-text')?.textContent; const button=box.querySelector('.copy-message'); if (!expected || !button) return false; button.click(); await new Promise(resolve => setTimeout(resolve,0)); return window.__copySmoke.at(-1)===expected && box.querySelector('.copy-feedback')?.textContent==='Copied.'; })()`);
  if (!copiedConnection) throw new Error("Connection status copy did not preserve the displayed message.");
  const onlineSnapshot = await evaluate<any>("window.putio.getState()");
  const unavailableSnapshot = structuredClone(onlineSnapshot);
  unavailableSnapshot.target = { mode: "remote", label: "Fixture", status: "error", message: "Fixture engine unavailable." };
  const expectedEngineError = presentUserError("Fixture engine unavailable.", { host: "remote" }).message;
  window.webContents.send("state", unavailableSnapshot);
  await waitFor(`document.querySelector('#engine-error .message-text')?.textContent === ${JSON.stringify(expectedEngineError)}`, "plain engine error reason");
  const copiedEngineError = await evaluate<boolean>(`(async () => { const box=document.querySelector('#engine-error'); box.querySelector('.copy-message')?.click(); await new Promise(resolve=>setTimeout(resolve,0)); return window.__copySmoke.at(-1)===${JSON.stringify(expectedEngineError)} && !box.textContent.includes('Fixture engine unavailable.'); })()`);
  if (!copiedEngineError) throw new Error("Engine connection error was not copyable.");
  window.webContents.send("state", onlineSnapshot);
  await waitFor("document.querySelector('#engine-error')?.hidden", "engine error cleared");
  await checkLayout("default General");
  await capture("general-default-not-connected");
  window.setSize(640, 560);
  await new Promise(resolve => setTimeout(resolve, 250));
  await checkLayout("narrow General");
  await capture("general-narrow-not-connected");
  await click("#primary-files");
  for (const view of ["files", "downloads", "transfers", "rules", "settings"]) {
    await click(`#nav-${view}`);
    await checkLayout(`narrow ${view}`);
    if (view === "downloads") await capture("downloads-narrow");
    const focused = await evaluate<boolean>(`(() => { const nav = document.querySelector('#nav-${view}'); nav.focus(); return document.activeElement === nav && nav.getAttribute('aria-current') === 'page'; })()`);
    if (!focused) throw new Error(`Navigation focus/current failed for ${view}.`);
  }
  window.setSize(892, 510);
  await new Promise(resolve => setTimeout(resolve, 250));
  await click("#advanced-token summary");
  await input("#settings-token", "fixture-token");
  await click("#settings-save");
  await waitFor(
    "document.querySelector('#connection-status')?.textContent.includes('Connected')",
    "token save",
  );
  await capture("general-default-connected");
  if (await evaluate<boolean>("Boolean(document.querySelector('#advanced-token')?.open)")) {
    await click("#advanced-token summary");
  }
  await documentationCapture("02-connect-account");
  openMagnet();
  await waitFor("document.querySelector('#magnet-destination').open && !document.querySelector('#magnet-save').disabled", "magnet destination chooser");
  await capture("magnet-destination-default");
  await click("#magnet-cancel");
  await waitFor("!document.querySelector('#magnet-destination').open", "magnet cancellation");
  await new Promise(resolve => setTimeout(resolve, 100));
  if (submittedTransferParents().length) throw new Error("Cancel submitted a magnet transfer.");
  openMagnet();
  await click("#magnet-folder-1");
  await waitFor("document.querySelector('#magnet-path').textContent.includes(' / Demo downloads') && !document.querySelector('#magnet-save').disabled", "nested magnet destination");
  await click("#magnet-save");
  for (let attempt = 0; !submittedTransferParents().length && attempt < 30; attempt++) await new Promise(resolve => setTimeout(resolve, 100));
  if (submittedTransferParents().join() !== "1") throw new Error("Magnet submission did not use the chosen folder exactly once.");

  const checkSearchPosition = async (stacked: boolean) => {
    try { await waitFor(`(document.querySelector('#global-search').getBoundingClientRect().top >= document.querySelector('#navigation').getBoundingClientRect().bottom) === ${stacked}`, 'responsive search position'); }
    catch {
      const bounds=await evaluate("(() => { const search=document.querySelector('#global-search').getBoundingClientRect(),nav=document.querySelector('#navigation').getBoundingClientRect();return {width:innerWidth,height:innerHeight,searchTop:search.top,searchLeft:search.left,navBottom:nav.bottom,navRight:nav.right}; })()");
      throw new Error(`Search layout did not respond to window width: expectedStacked=${stacked}; ${JSON.stringify(bounds)}`);
    }
  };
  await checkSearchPosition(false);
  window.setSize(360, 560);
  await new Promise(resolve => setTimeout(resolve, 250));
  await checkSearchPosition(true);
  await checkLayout("phone-width General");
  await input("#global-search", "example-data");
  await waitFor("Boolean(document.querySelector('#search-files-2'))", "nested file in global search");
  await capture("search-phone-width");
  await click("#search-files-2");
  await waitFor("document.querySelector('[data-file-id=\"2\"]').classList.contains('selected')", "search result opens selected file");
  await click('[data-file-id="1"] .expander');
  window.setSize(892, 510);
  await new Promise(resolve => setTimeout(resolve, 250));
  await click("#nav-downloads");
  const columnControls = await evaluate<boolean>(`(() => {
    const table = document.querySelector('#downloads-table');
    const first = () => table.tHead.rows[0].cells[0].textContent;
    const move = document.querySelector('#downloads-table-column-0');
    const resize = document.querySelector('#downloads-table-column-0-resize');
    const initial = move.parentElement.getBoundingClientRect().width;
    resize.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    if (move.parentElement.getBoundingClientRect().width <= initial) return false;
    move.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    if (first() !== 'Type') return false;
    document.querySelector('#downloads-table-reset').click();
    return first() === 'File' && Math.abs(move.parentElement.getBoundingClientRect().width - initial) <= 1;
  })()`);
  if (!columnControls) throw new Error("Column resize, reorder or reset failed.");
  const columnPoint = (id: string) => evaluate<{ x: number; y: number }>(`(() => {
    const rect = document.getElementById('${id}').getBoundingClientRect();
    return { x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2) };
  })()`);
  const dragColumn = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    const devtools = window.webContents.debugger;
    devtools.attach("1.3");
    try {
      await devtools.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", ...from, button: "left", buttons: 1, clickCount: 1 });
      await devtools.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...to, button: "left", buttons: 1 });
      await devtools.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", ...to, button: "left", buttons: 0, clickCount: 1 });
    } finally { devtools.detach(); }
  };
  const resizePoint = await columnPoint("downloads-table-column-0-resize");
  await dragColumn(resizePoint, { x: resizePoint.x + 48, y: resizePoint.y });
  await waitFor("JSON.parse(localStorage.getItem('putio.columns.downloads-table') ?? 'null')?.widths[0] > 240", "dragging a column edge");
  await dragColumn(await columnPoint("downloads-table-column-0"), await columnPoint("downloads-table-column-1"));
  await waitFor("document.querySelector('#downloads-table thead th').textContent === 'Type'", "dragging a column header");
  if (await evaluate<boolean>("!!document.querySelector('#downloads-table th[aria-sort]')")) throw new Error("Dragging a header sorted the downloads.");
  await click("#nav-transfers");
  await click("#nav-downloads");
  await waitFor("document.querySelector('#downloads-table thead th').textContent === 'Type'", "persisted column layout");
  await click("#downloads-table-reset");
  await capture("downloads-columns-default");
  await click("#nav-settings");
  await click("#settings-tab-connections");
  await click("#settings-tab-local");
  await waitFor(
    "Boolean(document.querySelector('#settings-directory') && document.querySelector('#settings-parallel') && document.querySelector('#settings-interval'))",
    "download settings",
  );
  const stageDefaults = await evaluate<boolean>(`(() => { const toggle = document.querySelector('#settings-stage-downloads'); const root = document.querySelector('#settings-staging-directory'); const budget = document.querySelector('#settings-staging-budget'); const reserve = document.querySelector('#settings-staging-reserve'); return !!toggle && !toggle.checked && !!root && !root.readOnly && !!document.querySelector('#settings-staging-browse') && budget?.value === '20' && reserve?.value === '10'; })()`);
  if (!stageDefaults) throw new Error("Local staging settings did not show the default-off policy and local picker.");
  const deleteLabels = await evaluate<boolean>(`document.querySelector('#settings-content').textContent.includes("Delete files from Put.io") && document.querySelector('#settings-content').textContent.includes("Don't delete files from Put.io")`);
  if (!deleteLabels) throw new Error("Explicit deletion labels are missing.");
  const folderDefault = await evaluate<boolean>(`!document.querySelector('#settings-delete-folders').checked && document.querySelector('#settings-content').textContent.includes('Also deletes excluded files')`);
  if (!folderDefault) throw new Error("Folder cleanup default or consequence is missing.");
  await documentationCapture("03-download-settings", 1250);
  await click("#settings-delete-folders");
  await click("#settings-save");
  await waitFor(`window.putio.getState().then(s => s.settings.deleteSourceFolders && document.querySelector('#settings-delete-folders')?.checked && document.querySelector('#notice .message-text')?.textContent === 'Settings saved.')`, "folder cleanup setting saved and rendered");
  await click("#settings-tab-desktop");
  await waitFor(
    "Boolean(document.querySelector('#settings-tooltips') && document.querySelector('#settings-autostart'))",
    "interface settings",
  );
  await click("#settings-tooltips");
  await waitFor("document.querySelector('#settings-tooltips')?.checked === false", "tooltip preference draft disabled");
  await click("#settings-save");
  await waitFor(`window.putio.getState().then(s => !s.settings.showToolTips && !document.querySelector('#nav-rules').hasAttribute('title') && !document.querySelector('#nav-rules').hasAttribute('aria-description') && document.querySelector('#notice .message-text')?.textContent === 'Settings saved.')`, "tooltip preference disabled and rendered");
  await click("#settings-tooltips");
  await click("#settings-save");
  await waitFor(`window.putio.getState().then(s => s.settings.showToolTips && document.querySelector('#nav-rules').getAttribute('aria-description')?.includes('selected put.io folders') && document.querySelector('#notice .message-text')?.textContent === 'Settings saved.')`, "tooltip preference enabled and accessible explanation rendered");
  await click("#primary-files");
  await click("#files-refresh");
  await waitFor(
    "Boolean(document.querySelector('[data-file-id=\"1\"]'))",
    "fixture folder",
  );
  fixtureStage = "files-context-root";
  await evaluate(`(() => { const p=window.__contextSmoke={owner:0,resizes:0,outsidePointers:0,beforeResizes:0,beforeOutside:0}; window.addEventListener('resize',()=>{p.resizes=Math.min(1024,p.resizes+1)}); document.addEventListener('pointerdown',event=>{const menu=document.querySelector('.context-menu');if(menu&&!menu.contains(event.target))p.outsidePointers=Math.min(1024,p.outsidePointers+1)},true); })()`);
  await evaluate(`(() => { const p=window.__contextSmoke;p.beforeResizes=p.resizes;p.beforeOutside=p.outsidePointers;document.querySelector('[data-file-id="0"]').dispatchEvent(new MouseEvent('contextmenu', {bubbles:true, clientX:30, clientY:180}));p.opened=!!document.querySelector('.context-menu'); })()`);
  const rootMenu = await evaluate<boolean>(`(() => { const menu = document.querySelector('.context-menu'); return !!menu && [...menu.querySelectorAll('[aria-haspopup="menu"]')].map(b => b.textContent.trim()).join(',').includes('Download') && [...menu.querySelectorAll('[aria-haspopup="menu"]')].every(b => b.querySelector('.ui-icon')); })()`);
  if (!rootMenu) throw new Error("Files root context menu must expose icon-labeled task groups.");
  await evaluate(`document.querySelector('.context-menu [data-group="Manage"]').click()`);
  const rootDeleteDisabled = await evaluate<boolean>(`document.querySelector('[data-context-action="files-delete"]')?.getAttribute('aria-disabled') === 'true'`);
  if (!rootDeleteDisabled) throw new Error("The root context menu must prevent deletion.");
  if (!await evaluate<boolean>(`document.querySelector('[data-context-action="files-move"]')?.getAttribute('aria-disabled') === 'true'`))
    throw new Error("The root cannot be moved.");
  await capture("context-files-default");
  fixtureStage = "files-context-narrow";
  await resizeContextViewport(640, 560);
  await evaluate(`(() => { const p=window.__contextSmoke;p.beforeResizes=p.resizes;p.beforeOutside=p.outsidePointers;document.querySelector('[data-file-id="0"] .row-more').click();p.opened=!!document.querySelector('.context-menu');document.querySelector('.context-menu [data-group="Manage"]').click(); })()`);
  await capture("context-files-narrow");
  fixtureStage = "files-context-restored";
  await resizeContextViewport(892, 510);
  await evaluate(`(() => { const p=window.__contextSmoke;p.beforeResizes=p.resizes;p.beforeOutside=p.outsidePointers;document.querySelector('[data-file-id="0"] .row-more').click();p.opened=!!document.querySelector('.context-menu');document.querySelector('.context-menu [data-group="Manage"]').click(); })()`);
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))`);
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))`);
  await click('[data-file-id="1"]');
  await click('[data-file-id="1"] .expander');
  await waitFor(
    "Boolean(document.querySelector('[data-file-id=\"2\"]'))",
    "lazy folder children",
  );
  await capture("files-expanded-connected");
  await documentationCapture("04-browse-files");
  fixtureStage = "files-context-file";
  await evaluate(`(() => { const p=window.__contextSmoke;p.owner=2;p.beforeResizes=p.resizes;p.beforeOutside=p.outsidePointers;document.querySelector('[data-file-id="2"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: innerWidth - 4, clientY: innerHeight - 4 }));p.opened=!!document.querySelector('.context-menu'); })()`);
  await click('.context-menu [data-group="Manage"]');
  await click('[data-context-action="files-move"]');
  fixtureStage = "files-move-picker";
  await click('.move-picker button[aria-label="Expand Projects"]');
  await waitFor(`Boolean(document.querySelector('[data-move-folder="31"]'))`, "nested move destinations");
  if (!await evaluate<boolean>(`document.querySelector('[data-move-folder="1"]').disabled && !document.querySelector('[data-move-folder="2"]')`))
    throw new Error("The picker must omit files and disable the item's current folder.");
  await click('[data-move-folder="31"]');
  await capture("move-picker-default");
  window.setSize(640, 480);
  await waitFor(`(() => {
    const picker = document.querySelector('.move-picker');
    const tree = picker.querySelector('.move-tree');
    const r = picker.getBoundingClientRect();
    const footer = picker.querySelector('footer').getBoundingClientRect();
    return r.left >= 4 && r.top >= 4 && r.right <= innerWidth - 4 && r.bottom <= innerHeight - 4
      && tree.scrollHeight > tree.clientHeight && footer.bottom <= r.bottom;
  })()`, "move picker and footer fit the narrow window");
  await capture("move-picker-narrow");
  await click(".move-picker footer .button");
  await waitFor(`document.querySelector('#notice').textContent.includes('to Finished') && !document.querySelector('[data-file-id="2"]')`, "file moved into a nested folder");
  await click('[data-file-id="30"] .expander');
  await click('[data-file-id="31"] .expander');
  await waitFor(`Boolean(document.querySelector('[data-file-id="2"]'))`, "moved file appears after opening destination");
  const drag = (source: string, target: string) => evaluate<boolean>(`(() => {
    const from = document.querySelector('[data-file-id="${source}"]');
    const to = document.querySelector('[data-file-id="${target}"]');
    const dataTransfer = new DataTransfer();
    const send = (row, type) => row.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    send(from, 'dragstart');
    const allowed = !send(to, 'dragover') && to.classList.contains('drop-target');
    send(to, 'drop');
    send(from, 'dragend');
    return allowed;
  })()`);
  if (await drag("30", "31")) throw new Error("A folder cannot be dropped into its descendant.");
  if (await drag("2", "31")) throw new Error("An item cannot be dropped into its current folder.");
  if (!await drag("2", "1")) throw new Error("A valid folder must show drop feedback.");
  await waitFor(`document.querySelector('#notice').textContent.includes('to Demo downloads') && Boolean(document.querySelector('[data-file-id="2"]'))`, "drag move refreshes both folders");
  if (!await drag("31", "0")) throw new Error("A nested folder must be draggable to the root.");
  await waitFor(`document.querySelector('#notice').textContent.includes('to Put.io root') && window.putio.listFiles("0").then(files => files.some(file => file.id === "31"))`, "folder drag changes its parent to root");
  if (!await drag("31", "30")) throw new Error("A root folder must be draggable into another folder.");
  await waitFor(`document.querySelector('#notice').textContent.includes('to Projects') && window.putio.listFiles("30").then(files => files.some(file => file.id === "31"))`, "folder drag restores its original parent");
  window.setSize(892, 510);
  fixtureStage = "scenario";
  await click('[data-file-id="1"]');
  fixtureStage = "media-rule-create";
  await click("#files-rule");
  await waitFor("document.querySelector('#dialog')?.open", "Files rule dialog");
  if (!await evaluate<boolean>(`!document.querySelector('#dialog-media-enabled')?.checked && document.querySelector('#dialog-media-languages-en')?.closest('details')?.hidden`)) throw new Error("New rules must default to media cleanup off.");
  await click("#dialog-media-enabled");
  await waitFor(`!document.querySelector('#dialog-media-languages-en')?.closest('details')?.hidden`, "media language controls revealed");
  await evaluate(`document.querySelector('#dialog-media-languages-en').closest('details').querySelector('summary').click()`);
  await click("#dialog-media-languages-en");
  await click("#dialog-media-languages-es");
  const prefilled = await evaluate<boolean>(`document.querySelector('#dialog-directory').value === 'Demo downloads'`);
  if (!prefilled) throw new Error("Selected folder did not prefill the rule destination.");
  const dialogStable = await evaluate<boolean>(`(async () => { const field = document.querySelector('#dialog-directory'); field.focus(); await window.putio.saveSettings({}); return document.querySelector('#dialog').open && field.value === 'Demo downloads' && document.activeElement === field; })()`);
  if (!dialogStable) throw new Error("Rule draft or focus changed during a snapshot.");
  const inheritedFolder = await evaluate<boolean>(`document.querySelector('#dialog-folders').value === 'inherit' && document.querySelector('#dialog-effective').textContent.includes('folder cleanup skipped because source files are kept')`);
  if (!inheritedFolder) throw new Error("Inherited folder cleanup or keep-file precedence is missing.");
  await evaluate(`(() => { const s = document.querySelector('#dialog-folders'); s.value = 'false'; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await input("#dialog-extensions", "bin");
  await input("#dialog-minimum", "0");
  await documentationCapture("05-automatic-rule", 1350);
  await click("#dialog-submit");
  await waitFor(`window.putio.getState().then(s => s.rules.some(r => r.folderId === '1' && r.media?.enabled && r.media.languages.join(',') === 'en,es'))`, "media rule saved from Files");
  await click("#nav-rules");
  await checkLayout("Rules");
  await waitFor("Boolean(document.querySelector('#rules-table tbody tr'))", "saved rule");
  await capture("rules-default");
  const rulesSnapshot = await evaluate<any>("window.putio.getState()");
  const pausedRulesSnapshot = structuredClone(rulesSnapshot); pausedRulesSnapshot.paused = true;
  window.webContents.send("state", pausedRulesSnapshot);
  await waitFor("document.querySelector('#rules-check')?.disabled && document.querySelector('#scan-status .message-text')?.textContent.includes('Rule checks are unavailable')", "paused rules explanation");
  const pausedExplanation = await evaluate<boolean>(`(async () => { const box=document.querySelector('#scan-status'); const text=box.querySelector('.message-text')?.textContent; box.querySelector('.copy-message')?.click(); await new Promise(resolve=>setTimeout(resolve,0)); return !!text && window.__copySmoke.at(-1)===text; })()`);
  if (!pausedExplanation) throw new Error("Paused rule explanation was not copyable.");
  window.webContents.send("state", rulesSnapshot);
  await waitFor("!document.querySelector('#rules-check')?.disabled", "resumed rules available");
  await click("#rules-table tbody tr");
  await click("#rules-edit");
  fixtureStage = "media-rule-edit";
  if (!await evaluate<boolean>(`document.querySelector('#dialog-media-enabled')?.checked && document.querySelector('#dialog-media-languages-en')?.checked && document.querySelector('#dialog-media-languages-es')?.checked`)) throw new Error("Saved media choices did not reopen in Auto Downloads.");
  const savedFolderOverride = await evaluate<boolean>(`document.querySelector('#dialog-folders').value === 'false'`);
  if (!savedFolderOverride) throw new Error("Rule folder cleanup override did not persist.");
  await input("#dialog-minimum", "300");
  await evaluate(`(() => { const s = document.querySelector('#dialog-schedule'); s.value = 'daily'; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await input("#dialog-time", "09:30");
  await click("#dialog-submit");
  await waitFor("document.querySelector('#rules-table tbody tr')?.textContent.includes('Daily 09:30')", "edited schedule");
  if (!await evaluate<boolean>(`window.putio.getState().then(s => s.rules.some(r => r.folderId === '1' && r.media?.enabled && r.media.languages.join(',') === 'en,es'))`)) throw new Error("Editing the rule lost the media choices.");
  fixtureStage = "scenario";
  await click("#nav-transfers");
  await checkLayout("Transfers");
  await capture("transfers-default");
  await click("#transfers-refresh");
  await waitFor(
    "Boolean(document.querySelector('[data-transfer-id=\"3\"]'))",
    "fixture transfer",
  );
  await click("#nav-files");
  await click('[data-file-id="2"]');
  await click("#files-download");
  await evaluate(`(() => { const s = document.querySelector('#dialog-folders'); s.value = 'true'; s.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  const manualKeep = await evaluate<boolean>(`document.querySelector('#dialog-effective').textContent.includes('folder cleanup skipped because source files are kept')`);
  if (!manualKeep) throw new Error("Manual Keep did not override folder cleanup.");
  await click("#dialog-submit");
  await click("#nav-downloads");
  await waitFor(
    "Boolean(document.querySelector('#downloads-table tbody tr'))",
    "download job",
  );
  await checkLayout("Downloads");
  await capture("downloads-default");
  const downloadsFit = `(() => {
    const table = document.querySelector('#downloads-table');
    const wrapper = table?.parentElement;
    const headers = table?.querySelectorAll('th');
    const progress = table?.querySelector('progress');
    if (!table || !wrapper || !headers || !progress) return false;
    const bounds = progress.getBoundingClientRect();
    return headers.length === 5 && headers[4].textContent === 'Status'
      && wrapper.scrollWidth <= wrapper.clientWidth + 1
      && bounds.width > 0 && bounds.left >= 0 && bounds.right <= window.innerWidth
      && bounds.top >= 0 && bounds.bottom <= window.innerHeight;
  })()`;
  try {
    // Capturing evidence waits for a paint; ordinary CI smoke has no capture delay.
    // Require the identical layout predicate after asynchronous resize/font work settles.
    await waitFor(downloadsFit, "Downloads status and progress fit the default window");
  } catch {
    const geometry = await evaluate<Record<string, unknown>>(`(() => {
      const table = document.querySelector('#downloads-table');
      const wrapper = table?.parentElement;
      const headers = table?.querySelectorAll('th');
      const progress = table?.querySelector('progress');
      const main = document.querySelector('main');
      const rect = element => {
        if (!element) return null;
        const bounds = element.getBoundingClientRect();
        return { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom, width: bounds.width, height: bounds.height };
      };
      return {
        viewport: { width: innerWidth, height: innerHeight, scale: devicePixelRatio },
        fontsLoaded: document.fonts.status === 'loaded',
        headerCount: headers?.length ?? 0,
        statusHeadingCorrect: headers?.[4]?.textContent === 'Status',
        wrapper: wrapper ? { clientWidth: wrapper.clientWidth, scrollWidth: wrapper.scrollWidth, bounds: rect(wrapper) } : null,
        progress: rect(progress),
        main: main ? { scrollTop: main.scrollTop, clientHeight: main.clientHeight, bounds: rect(main) } : null,
      };
    })()`);
    throw new Error(`Downloads status or progress is clipped at the default window size. Geometry: ${JSON.stringify({ nativeSize: window.getSize(), nativeContentSize: window.getContentSize(), ...geometry })}`);
  }
  await click("#downloads-table tbody tr");
  const originalJob = await evaluate<string>("window.putio.getState().then(s => s.jobs[0].id)");
  await waitFor("window.putio.getState().then(s => s.jobs[0].status === 'downloading' && s.jobs[0].bytesReceived > 0)", "partial download before pause");
  await click("#downloads-pause");
  await waitFor("window.putio.getState().then(s => s.paused && s.jobs[0].status === 'paused')", "active download paused");
  const pausedBytes = await evaluate<number>("window.putio.getState().then(s => s.jobs[0].bytesReceived)");
  await new Promise(resolve => setTimeout(resolve, 400));
  if (await evaluate<number>("window.putio.getState().then(s => s.jobs[0].bytesReceived)") !== pausedBytes) throw new Error("Paused bytes continued changing.");
  if (await evaluate<boolean>("document.querySelector('#downloads-cancel').disabled")) throw new Error("Cancel must be available on a paused download.");
  await capture("downloads-paused-default");
  window.setSize(640, 560); await new Promise(resolve => setTimeout(resolve, 250));
  await checkLayout("narrow paused Downloads"); await capture("downloads-paused-narrow");
  window.setSize(892, 510); await new Promise(resolve => setTimeout(resolve, 250));
  const cancelDuringRestart = async (control: "#downloads-cancel" | "#downloads-cancel-all") => {
    const realOpen = fs.open;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    fs.open = async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      if (String(args[0]).endsWith(".download") && args[1] === "r+") {
        const truncate = handle.truncate.bind(handle);
        handle.truncate = async (...truncateArgs) => { await gate; return truncate(...truncateArgs); };
      }
      return handle;
    };
    try {
      await click("#downloads-pause");
      try { await waitFor("document.querySelector('#downloads-table tbody tr')?.textContent.includes('Restarting')", "held restarting row"); }
      catch (error) {
        const state = await evaluate<{ paused: boolean; jobs: { status: string; bytesReceived: number; error?: string }[] }>("window.putio.getState().then(s => ({paused:s.paused, jobs:s.jobs.map(j => ({status:j.status, bytesReceived:j.bytesReceived, error:j.error}))}))");
        throw new Error(`Held restarting prerequisite failed: ${JSON.stringify(state)}; ${String(error)}`);
      }
      const enabled = await evaluate<boolean[]>("[!document.querySelector('#downloads-cancel').disabled, !document.querySelector('#downloads-cancel-all').disabled]");
      if (!enabled.every(Boolean)) throw new Error(`Restarting selected Cancel and Cancel all must be enabled: ${enabled}`);
      if (control === "#downloads-cancel") {
        await capture("downloads-restarting-default");
        window.setSize(640, 560); await new Promise(resolve => setTimeout(resolve, 250));
        await checkLayout("narrow restarting Downloads"); await capture("downloads-restarting-narrow");
        window.setSize(892, 510); await new Promise(resolve => setTimeout(resolve, 250));
      }
      await click(control);
    } finally { release(); fs.open = realOpen; }
    await waitFor("window.putio.getState().then(s => s.jobs[0].status === 'canceled')", "restarting download canceled");
    if (await evaluate<string>("window.putio.getState().then(s => s.jobs[0].id)") !== originalJob) throw new Error("Cancel replaced the original row.");
  };
  await cancelDuringRestart("#downloads-cancel");
  await click("#downloads-retry");
  await waitFor("window.putio.getState().then(s => s.jobs[0].status === 'downloading' && s.jobs[0].bytesReceived > 0)", "same download retried");
  if (await evaluate<string>("window.putio.getState().then(s => s.jobs[0].id)") !== originalJob) throw new Error("Retry replaced the original row.");
  await click("#downloads-pause");
  await waitFor("window.putio.getState().then(s => s.paused && s.jobs[0].status === 'paused')", "retried download paused");
  await cancelDuringRestart("#downloads-cancel-all");
  await click("#nav-files");
  await click('[data-file-id="2"]');
  await click("#files-zip");
  await click("#dialog-submit");
  await click("#nav-downloads");
  await waitFor(
    "document.querySelectorAll('#downloads-table tbody tr').length >= 2",
    "ZIP download job",
  );
  await waitFor(
    "Array.from(document.querySelectorAll('#downloads-table tbody tr')).some(row => /complete/i.test(row.textContent || ''))",
    "ZIP completion",
  );
  await documentationCapture("06-download-progress");
  await evaluate("window.putio.downloadFile('3', {deleteAfterDownload:true})");
  await waitFor("window.putio.getState().then(s => s.jobs.some(j => j.name === 'unknown.bin' && j.status === 'unverified'))", "unverified download");
  const unverifiedText = await evaluate<string>(`[...document.querySelectorAll('#downloads-table tbody tr')].find(row => row.textContent.includes('unknown.bin'))?.querySelector('.download-status > div .message-text')?.textContent || ''`);
  if (unverifiedText !== "Downloaded - not verified") throw new Error(`Unverified download status: expected Downloaded - not verified; got ${unverifiedText}`);
  await evaluate(`[...document.querySelectorAll('#downloads-table tbody tr')].find(row => row.textContent.includes('unknown.bin')).scrollIntoView({block:'center'})`);
  await capture("downloads-unverified-default");
  window.setSize(640, 560); await new Promise(resolve => setTimeout(resolve, 250));
  await checkLayout("narrow unverified Downloads");
  await evaluate(`[...document.querySelectorAll('#downloads-table tbody tr')].find(row => row.textContent.includes('unknown.bin')).scrollIntoView({block:'center'})`);
  await capture("downloads-unverified-narrow");
  window.setSize(892, 510); await new Promise(resolve => setTimeout(resolve, 250));
  await evaluate("window.putio.downloadFile('12', {deleteAfterDownload:true})");
  await waitFor("window.putio.getState().then(s => s.jobs.some(j => j.name === 'cleanup-warning.bin' && j.status === 'completed' && j.verification === 'verified' && ['failed', 'unknown'].includes(j.cleanupStatus) && j.cleanupWarning))", "verified download with cleanup warning");
  const cleanupId = await evaluate<string>("window.putio.getState().then(s => s.jobs.find(j => j.name === 'cleanup-warning.bin').id)");
  const warning = await evaluate<string>(`window.putio.getState().then(s => s.jobs.find(j => j.id === ${JSON.stringify(cleanupId)}).cleanupWarning)`);
  const warningContext = await evaluate<any>(`window.putio.getState().then(s => ({...s.jobs.find(j => j.id === ${JSON.stringify(cleanupId)}),host:s.target?.mode}))`);
  const expectedWarning = presentUserError(warning, warningContext).message;
  await evaluate(`document.querySelector(${JSON.stringify(`[data-job-id="${cleanupId}"]`)}).click()`);
  const cleanupCopy = await evaluate<string[]>(`[...document.querySelector(${JSON.stringify(`[data-job-id="${cleanupId}"]`)}).querySelectorAll('.download-status > div')].map(el => el.textContent)`);
  if (!cleanupCopy.some(text => text.includes(expectedWarning)) || cleanupCopy.some(text => text.includes(warning))) throw new Error("Plain cleanup warning missing or raw diagnostic visible.");
  if (!cleanupCopy[0].toLowerCase().includes('complete') || cleanupCopy[0].includes(expectedWarning)) throw new Error("Local completion and cleanup warning must be separate.");
  const cleanupFocus = await evaluate<boolean>(`(() => { const b = document.querySelector('#downloads-open'); b.focus(); return document.activeElement === b; })()`);
  if (!cleanupFocus) throw new Error("Download toolbar cannot receive keyboard focus with cleanup warning.");
  await capture("downloads-cleanup-warning-default", cleanupId, expectedWarning);
  window.setSize(640, 560); await new Promise(resolve => setTimeout(resolve, 250));
  await checkLayout("narrow cleanup warning Downloads");
  await capture("downloads-cleanup-warning-narrow", cleanupId, expectedWarning);
  window.setSize(892, 510); await new Promise(resolve => setTimeout(resolve, 250));
  if (!await evaluate<boolean>(`window.putio.getState().then(s => s.jobs.filter(j => j.name === 'cleanup-warning.bin' && j.id === ${JSON.stringify(cleanupId)}).length === 1)`)) throw new Error("Cleanup warning changed the download row identity.");
  // Hold the durable folder in-flight marker, not the HTTP delete itself.
  for (const [fileId, control] of [[13, "#downloads-cancel"], [14, "#downloads-cancel-all"]] as const) {
    const realWrite = fs.writeFile;
    let release!: () => void;
    let held!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { held = resolve; });
    let gated = false;
    fs.writeFile = async (...args: Parameters<typeof fs.writeFile>) => {
      if (!gated && String(args[0]).endsWith("engine.json.tmp") && typeof args[1] === "string") {
        const saved = JSON.parse(args[1]);
        const job = saved.jobs?.find((item: { name: string }) => item.name === `folder-pending-${fileId}.bin`);
        const marker = job && saved.recovery?.[job.id]?.cleanup;
        if (marker?.step === "folder" && marker.phase === "in-flight") {
          gated = true; held(); await gate;
        }
      }
      return realWrite(...args);
    };
    let jobId = "";
    try {
      await evaluate(`window.putio.downloadFile('${fileId}', {deleteAfterDownload:true, deleteSourceFolders:true})`);
      await Promise.race([reached, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Folder marker was not reached.")), 15000))]);
      await waitFor(`window.putio.getState().then(s => s.jobs.some(j => j.name === 'folder-pending-${fileId}.bin' && j.status === 'completed' && j.cleanupPending === true))`, "completed pending folder cleanup");
      jobId = await evaluate<string>(`window.putio.getState().then(s => s.jobs.find(j => j.name === 'folder-pending-${fileId}.bin').id)`);
      await evaluate(`document.querySelector(${JSON.stringify(`[data-job-id="${jobId}"]`)}).click()`);
      const controls = await evaluate<boolean[]>(`[!document.querySelector('#downloads-cancel').disabled, !document.querySelector('#downloads-cancel-all').disabled]`);
      if (!controls.every(Boolean)) throw new Error(`Completed pending folder cleanup controls disabled: ${controls}`);
      if (control === "#downloads-cancel") await click(control);
      else {
        await evaluate(`(() => { window.__folderCancelEvents = []; for (const type of ['keydown', 'keyup', 'click']) document.addEventListener(type, e => { const target = e.target; if (target?.id !== 'downloads-cancel-all') return; window.__folderCancelEvents.push({type, key:e.key, code:e.code, trusted:e.isTrusted, prevented:e.defaultPrevented, current:target === document.querySelector('#downloads-cancel-all'), connected:target.isConnected}); }, true); })()`);
        window.webContents.focus();
        const focused = await evaluate<boolean>(`(() => { const button = document.querySelector('${control}'); button.focus(); return document.activeElement === button && !button.disabled; })()`);
        if (!focused) throw new Error("Cancel all did not receive keyboard focus.");
        window.webContents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
        window.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
        window.webContents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
        await new Promise(resolve => setTimeout(resolve, 300));
        const events = await evaluate<{ type: string; trusted: boolean }[]>("window.__folderCancelEvents");
        if (!events.some(event => event.type === "click" && event.trusted)) throw new Error(`Native Cancel all keyboard activation was not delivered: ${JSON.stringify(events)}`);
      }
      try { await waitFor(`window.putio.getState().then(s => s.jobs.some(j => j.id === ${JSON.stringify(jobId)} && !j.cleanupPending))`, "pending folder cancellation intent"); }
      catch (error) {
        const details = await evaluate(`window.putio.getState().then(s => ({job:s.jobs.find(j => j.id === ${JSON.stringify(jobId)}), selected:document.querySelector('#downloads-table tr.selected')?.dataset.jobId, notice:document.querySelector('#notice')?.textContent}))`);
        throw new Error(`Folder cancellation ${fileId} (${control}) failed: ${JSON.stringify(details)}; ${String(error)}`);
      }
    } finally { release(); fs.writeFile = realWrite; }
    await waitFor(`window.putio.getState().then(s => s.jobs.some(j => j.id === ${JSON.stringify(jobId)} && j.status === 'completed' && !j.cleanupPending))`, "completed row retained after folder cancel");
    await new Promise(resolve => setTimeout(resolve, 400));
    if (folderDeleteCount(String(fileId + 10)) !== 0) throw new Error("Canceled pending folder was deleted.");
    const retained = await evaluate<boolean>(`window.putio.getState().then(s => s.jobs.filter(j => j.name === 'folder-pending-${fileId}.bin' && j.id === ${JSON.stringify(jobId)} && j.status === 'completed').length === 1)`);
    if (!retained) throw new Error("Folder cancellation changed local completion or row identity.");
  }
  await evaluate(`[...document.querySelectorAll('#downloads-table tbody tr')].find(row => row.textContent.includes('folder-pending-14.bin')).click()`);
  await waitFor(`document.querySelector('#downloads-cancel').disabled && document.querySelector('#downloads-cancel-all').disabled`, "retained completed row has no active cleanup controls");
  const realLink = fs.link;
  let releaseLink!: () => void, enteredLink!: () => void;
  const linkGate = new Promise<void>(resolve => { releaseLink = resolve; });
  const linkEntered = new Promise<void>(resolve => { enteredLink = resolve; });
  fs.link = async (existing, destination) => { if (String(destination).endsWith("finalizing.bin")) { enteredLink(); await linkGate; } return realLink(existing, destination); };
  try {
    await evaluate("window.putio.downloadFile('6', {deleteAfterDownload:true})");
    await waitFor("window.putio.getState().then(s => s.jobs.some(j => j.name === 'finalizing.bin' && j.status === 'finalizing'))", "publication in progress");
    // Finalizing precedes durable saves and the pre-link cancellation check.
    // This case exercises cancellation only after publication actually starts.
    let linkTimer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([linkEntered, new Promise<never>((_, reject) => { linkTimer = setTimeout(() => reject(new Error("Publication link was not reached.")), 15000); })]); }
    finally { if (linkTimer) clearTimeout(linkTimer); }
    await evaluate(`[...document.querySelectorAll('#downloads-table tbody tr')].find(row => row.textContent.includes('finalizing.bin')).click()`);
    if (await evaluate<boolean>("document.querySelector('#downloads-cancel').disabled")) throw new Error("Cancel must remain available while finalizing.");
    await click("#downloads-cancel");
  } finally { releaseLink(); fs.link = realLink; }
  await waitFor("window.putio.getState().then(s => s.jobs.some(j => j.name === 'finalizing.bin' && j.status === 'completed'))", "publication completed");
  await evaluate("window.putio.downloadFile('5', {deleteAfterDownload:true})");
  await waitFor("window.putio.getState().then(s => s.jobs.some(j => j.name === 'cleanup.bin' && j.status === 'cleaning'))", "cleanup in progress");
  await evaluate(`[...document.querySelectorAll('#downloads-table tbody tr')].find(row => row.textContent.includes('cleanup.bin')).click()`);
  if (await evaluate<boolean>("document.querySelector('#downloads-cancel').disabled")) throw new Error("Cancel must remain available while source cleanup is in progress.");
  await click("#downloads-cancel");
  await waitFor("window.putio.getState().then(s => s.jobs.some(j => j.name === 'cleanup.bin' && j.status === 'completed'))", "started cleanup completed");
  await evaluate("window.putio.downloadFile('4')");
  await waitFor("window.putio.getState().then(s => s.jobs.some(j => j.name === 'mismatch.bin' && j.status === 'needs-attention'))", "attention download");
  await evaluate(`[...document.querySelectorAll('#downloads-table tbody tr')].find(row => row.textContent.includes('mismatch.bin')).click()`);
  const retryEnabled = await evaluate<boolean>(`!document.querySelector('#downloads-retry')?.disabled`);
  if (!retryEnabled) throw new Error("Retry must be available for the selected needs-attention job.");
  await evaluate(`(() => { const row = [...document.querySelectorAll('#downloads-table tbody tr')].find(row => row.textContent.includes('mismatch.bin')); row.querySelector('.row-more').click(); document.querySelector('.context-menu [data-group="Recovery"]').click(); })()`);
  if (!await evaluate<boolean>(`document.querySelector('[data-context-action="downloads-retry"]')?.getAttribute('aria-disabled') === 'false'`)) throw new Error("Needs-attention context menu Retry must be enabled.");
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true})); document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true}));`);
  const attentionText = await evaluate<string>(`[...document.querySelectorAll('#downloads-table tbody tr')].find(row => row.textContent.includes('mismatch.bin'))?.querySelector('.download-status > div')?.textContent || ''`);
  if (!attentionText.startsWith("Needs attention")) throw new Error(`Needs attention label missing: ${attentionText}`);
  const selectRecovery = async (id: number) => {
    await evaluate(`window.putio.downloadFile('${id}')`);
    await waitFor(`window.putio.getState().then(s => s.jobs.some(j => j.name === 'recovery-${id}.bin' && j.status === 'waiting' && j.retryAt))`, `recovery ${id} waiting`);
    await evaluate(`(() => { const row = [...document.querySelectorAll('#downloads-table tbody tr')].find(row => row.textContent.includes('recovery-${id}.bin')); row.click(); row.scrollIntoView({block: 'center'}); })()`);
    return evaluate<string>(`window.putio.getState().then(s => s.jobs.find(j => j.name === 'recovery-${id}.bin').id)`);
  };
  const waitingId = await selectRecovery(7);
  const waitingDeadline = await evaluate<string>(`window.putio.getState().then(s => s.jobs.find(j => j.id === ${JSON.stringify(waitingId)}).retryAt)`);
  const waitingCopy = await evaluate<string>(`document.querySelector('[data-job-id="${waitingId}"] .download-status').textContent`);
  const expectedTime = new Intl.DateTimeFormat(undefined, { year: "2-digit", month: "2-digit", day: "2-digit", hour: "numeric", minute: "2-digit" }).format(new Date(waitingDeadline));
  if (!waitingCopy.includes("Waiting") || !waitingCopy.includes(expectedTime)) throw new Error(`Waiting status must show its authoritative retry time: ${waitingCopy}; expected ${expectedTime}`);
  const waitingControls = await evaluate<boolean[]>(`[!document.querySelector('#downloads-retry').disabled, !document.querySelector('#downloads-cancel').disabled, !document.querySelector('#downloads-cancel-all').disabled]`);
  if (!waitingControls.every(Boolean)) throw new Error(`Waiting controls disabled: ${waitingControls}`);
  // Exercise the combined renderer with a copying snapshot, without starting another transfer.
  const waitingSnapshot = await evaluate<any>("window.putio.getState()");
  const unverifiedSnapshot = structuredClone(waitingSnapshot);
  const unverifiedJob = unverifiedSnapshot.jobs.find((job: { id: string }) => job.id === waitingId);
  unverifiedJob.status = "unverified"; delete unverifiedJob.error; delete unverifiedJob.cleanupWarning; delete unverifiedJob.stagingWarning;
  window.webContents.send("state", unverifiedSnapshot);
  await waitFor(`document.querySelector('[data-job-id="${waitingId}"] .download-status .message-text')?.textContent === 'Downloaded - not verified'`, "unverified status rendered");
  const copiedStatus = await evaluate<boolean>(`(async () => { const row=document.querySelector('[data-job-id="${waitingId}"]'); row.querySelector('.download-status .copy-message')?.click(); await new Promise(resolve=>setTimeout(resolve,0)); return window.__copySmoke.at(-1)==='Downloaded - not verified'; })()`);
  if (!copiedStatus) throw new Error("Unverified download status was not copyable.");
  const copyingSnapshot = structuredClone(waitingSnapshot);
  const copyingJob = copyingSnapshot.jobs.find((job: { id: string }) => job.id === waitingId);
  copyingJob.status = "copying"; copyingJob.deliveryPhase = "copying"; copyingJob.deliveryBytesCopied = 2;
  window.webContents.send("state", copyingSnapshot);
  await waitFor(`document.querySelector('[data-job-id="${waitingId}"] .download-status')?.textContent.includes('Copying')`, "copying snapshot rendered");
  await evaluate(`document.querySelector('[data-job-id="${waitingId}"] .row-more').click(); document.querySelector('.context-menu [data-group="Manage"]').click()`);
  const copyingCancel = await evaluate<boolean>(`!document.querySelector('#downloads-cancel').disabled && !document.querySelector('#downloads-cancel-all').disabled && document.querySelector('[data-context-action="downloads-cancel"]')?.getAttribute('aria-disabled') === 'false'`);
  if (!copyingCancel) throw new Error("Copying must retain toolbar and context menu Cancel availability.");
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true})); document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true}));`);
  window.webContents.send("state", waitingSnapshot);
  await waitFor(`document.querySelector('[data-job-id="${waitingId}"] .download-status')?.textContent.includes('Waiting')`, "waiting snapshot restored");
  fixtureStage = "downloads-context-keyboard";
  await evaluate(`(() => { const p=window.__contextSmoke;p.view='downloads';p.owner=${JSON.stringify(waitingId)};p.beforeResizes=p.resizes;p.beforeOutside=p.outsidePointers;const row = document.querySelector('[data-job-id="${waitingId}"]'); row.focus(); row.dispatchEvent(new KeyboardEvent('keydown', {key:'F10',shiftKey:true,bubbles:true}));p.opened=!!document.querySelector('.context-menu'); })()`);
  await evaluate(`document.querySelector('.context-menu [data-group="Recovery"]').click()`);
  const waitingRetry = await evaluate<boolean>(`document.querySelector('[data-context-action="downloads-retry"]')?.getAttribute('aria-disabled') === 'false'`);
  if (!waitingRetry) throw new Error("Waiting context menu Retry must be enabled.");
  await capture("context-downloads-default");
  await evaluate("window.putio.pause()");
  await waitFor(`document.querySelector('[data-job-id="${waitingId}"]')?.classList.contains('selected') && document.querySelector('[data-context-action="downloads-retry"]')?.getAttribute('aria-disabled') === 'true'`, "paused snapshot updates open context menu");
  await evaluate("window.putio.resume()");
  await waitFor(`document.querySelector('[data-job-id="${waitingId}"]')?.classList.contains('selected') && document.querySelector('[data-context-action="downloads-retry"]')?.getAttribute('aria-disabled') === 'false'`, "waiting snapshot restores context Retry");
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true})); document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true}));`);
  if (!await evaluate<boolean>(`document.activeElement?.dataset.jobId === ${JSON.stringify(waitingId)}`)) throw new Error("Escape must restore the invoking download row.");
  fixtureStage = "downloads-context-tab";
  await evaluate(`(() => { const p=window.__contextSmoke;p.beforeResizes=p.resizes;p.beforeOutside=p.outsidePointers;document.querySelector('[data-job-id="${waitingId}"] .row-more').click();p.opened=!!document.querySelector('.context-menu'); })()`);
  window.webContents.focus();
  window.webContents.sendInputEvent({type:"keyDown",keyCode:"Tab"}); window.webContents.sendInputEvent({type:"keyUp",keyCode:"Tab"});
  await waitFor("!document.querySelector('.context-menu')", "Tab exits context menu");
  if (await evaluate<boolean>("document.activeElement === document.body")) throw new Error("Tab from context menu must preserve usable focus.");
  await capture("downloads-waiting-default", waitingId);
  fixtureStage = "downloads-context-narrow";
  await resizeContextViewport(640, 560);
  await checkLayout("narrow waiting Downloads"); await capture("downloads-waiting-narrow", waitingId);
  const moreFits = await evaluate<boolean>(`(() => { const button = document.querySelector('[data-job-id="${waitingId}"] .row-more'); const cell = button?.parentElement; if (!button || !cell) return false; const b=button.getBoundingClientRect(), c=cell.getBoundingClientRect(); return b.width > 0 && b.left >= c.left && b.right <= c.right + 1; })()`);
  if (!moreFits) throw new Error("Download More control is clipped at narrow width.");
  const longNameFits = await evaluate<boolean>(`(() => { const button = document.querySelector('[data-job-id="${waitingId}"] .row-more'); const cell = button.parentElement; const text = [...cell.childNodes].find(n => n.nodeType === Node.TEXT_NODE); const original = text.textContent; text.textContent = 'a-very-long-filename-'.repeat(15) + '.bin'; const b=button.getBoundingClientRect(), c=cell.getBoundingClientRect(); const fits=b.width > 0 && b.left >= c.left && b.right <= c.right + 1; text.textContent=original; return fits; })()`);
  if (!longNameFits) throw new Error("Long download filename clips its More control.");
  await evaluate(`(() => { const p=window.__contextSmoke;p.beforeResizes=p.resizes;p.beforeOutside=p.outsidePointers;document.querySelector('[data-job-id="${waitingId}"] .row-more').click();p.opened=!!document.querySelector('.context-menu');document.querySelector('.context-menu [data-group="Recovery"]').click(); })()`);
  await capture("context-downloads-narrow");
  const focus = await evaluate<boolean>(`(() => { const b = document.querySelector('#downloads-retry'); b.focus(); return document.activeElement === b; })()`);
  if (!focus) throw new Error("Waiting Retry cannot receive keyboard focus.");
  fixtureStage = "downloads-context-restored";
  await resizeContextViewport(892, 510);
  releaseWaitingFixture();
  await evaluate(`(() => { const p=window.__contextSmoke;p.beforeResizes=p.resizes;p.beforeOutside=p.outsidePointers;document.querySelector('[data-job-id="${waitingId}"] .row-more').click();p.opened=!!document.querySelector('.context-menu'); })()`);
  await evaluate(`document.querySelector('.context-menu [data-group="Recovery"]').click()`);
  await evaluate(`document.querySelector('[data-context-action="downloads-retry"]').click()`);
  await waitFor(`window.putio.getState().then(s => s.jobs.some(j => j.id === ${JSON.stringify(waitingId)} && j.status === 'completed'))`, "waiting manual retry completed");
  if (await evaluate<number>(`window.putio.getState().then(s => s.jobs.filter(j => j.name === 'recovery-7.bin').length)`) !== 1) throw new Error("Retry duplicated the waiting row.");
  fixtureStage = "scenario";
  for (const [id, control] of [[10, "#downloads-cancel"], [11, "#downloads-cancel-all"]] as const) {
    const jobId = await selectRecovery(id);
    if (id === 10) {
      await evaluate(`document.querySelector('[data-job-id="${jobId}"] .row-more').click()`);
      await evaluate(`document.querySelector('.context-menu [data-group="Manage"]').click()`);
      if (!await evaluate<boolean>(`document.querySelector('[data-context-action="downloads-cancel"]')?.getAttribute('aria-disabled') === 'false'`)) throw new Error("Waiting context menu Cancel must be enabled.");
      await evaluate(`document.querySelector('[data-context-action="downloads-cancel"]').click()`);
    } else await click(control);
    await waitFor(`window.putio.getState().then(s => s.jobs.some(j => j.id === ${JSON.stringify(jobId)} && j.status === 'canceled'))`, `waiting ${id} canceled`);
    await new Promise(resolve => setTimeout(resolve, 1200));
    if (!await evaluate<boolean>(`window.putio.getState().then(s => s.jobs.filter(j => j.id === ${JSON.stringify(jobId)} && j.status === 'canceled').length === 1)`)) throw new Error("Canceled waiting row revived or duplicated.");
  }
  for (const [id, control] of [[8, "#downloads-cancel"], [9, "#downloads-cancel-all"]] as const) {
    const jobId = await selectRecovery(id);
    await waitFor(`window.putio.getState().then(s => s.jobs.some(j => j.id === ${JSON.stringify(jobId)} && j.status === 'recovering'))`, `recovery ${id} held`);
    const copy = await evaluate<string>(`document.querySelector('[data-job-id="${jobId}"] .download-status').textContent`);
    if (!copy.includes("Recovering")) throw new Error(`Recovering label missing: ${copy}`);
    const controls = await evaluate<boolean[]>(`[!document.querySelector('#downloads-cancel').disabled, !document.querySelector('#downloads-cancel-all').disabled]`);
    if (!controls.every(Boolean)) throw new Error(`Recovering controls disabled: ${controls}`);
    if (id === 8) {
      await capture("downloads-recovering-default", jobId);
      window.setSize(640, 560); await new Promise(resolve => setTimeout(resolve, 250));
      await checkLayout("narrow recovering Downloads"); await capture("downloads-recovering-narrow", jobId);
      window.setSize(892, 510); await new Promise(resolve => setTimeout(resolve, 250));
    }
    await click(control);
    await waitFor(`window.putio.getState().then(s => s.jobs.some(j => j.id === ${JSON.stringify(jobId)} && j.status === 'canceled'))`, `recovery ${id} canceled`);
    await new Promise(resolve => setTimeout(resolve, 1400));
    if (!await evaluate<boolean>(`window.putio.getState().then(s => s.jobs.filter(j => j.id === ${JSON.stringify(jobId)} && j.status === 'canceled').length === 1)`)) throw new Error("Canceled recovery revived or duplicated.");
  }
  await exerciseMediaEditor();
  // Exercise the actual renderer -> preload -> IPC -> engine path before any job can start.
  const overrides = await evaluate<boolean>(`(async () => {
    await window.putio.pause();
    await window.putio.saveSettings({deleteAfterDownload:true, deleteSourceFolders:true});
    await window.putio.downloadFile('2', {deleteAfterDownload:false, deleteSourceFolders:true, speedLimitBytesPerSecond:12345});
    await window.putio.downloadZip('1', {deleteAfterDownload:false, deleteSourceFolders:false, speedLimitBytesPerSecond:23456});
    const state = await window.putio.getState();
    const checked = state.jobs.filter(job => job.deleteAfterDownload === false && ((job.speedLimitBytesPerSecond === 12345 && job.deleteSourceFolders === true) || (job.speedLimitBytesPerSecond === 23456 && job.deleteSourceFolders === false)));
    await window.putio.cancelDownloads(checked.map(job => job.id));
    await window.putio.saveSettings({deleteAfterDownload:false, deleteSourceFolders:false});
    await window.putio.resume();
    return checked.length === 2;
  })()`);
  if (!overrides) throw new Error("Download overrides were lost through the desktop bridge.");
  const fileHeader = "downloads-table-column-0";
  await evaluate(`document.getElementById('${fileHeader}').scrollIntoView({ block: 'nearest', inline: 'nearest' })`);
  const filePoint = await columnPoint(fileHeader);
  await dragColumn(filePoint, filePoint);
  const filesSorted = (direction: "ascending" | "descending") => evaluate<boolean>(`(() => {
    const files = [...document.querySelectorAll('#downloads-table .record-name')].map(cell => cell.textContent);
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    const order = ${direction === "ascending" ? 1 : -1};
    return new Set(files).size > 1 &&
      document.querySelector('#${fileHeader}').parentElement.getAttribute('aria-sort') === '${direction}' &&
      files.slice(1).every((file, index) => order * collator.compare(files[index], file) <= 0);
  })()`);
  if (!await filesSorted("ascending")) {
    const header = await evaluate<string | null>(`document.getElementById('${fileHeader}').parentElement.getAttribute('aria-sort')`);
    throw new Error(`Clicking a download header did not sort by filename (aria-sort: ${header}).`);
  }
  await click("#" + fileHeader);
  if (!await filesSorted("descending")) throw new Error("Activating a sorted download header did not reverse the sort.");
  await click("#downloads-table-column-3");
  const incompleteLast = await evaluate<boolean>(`(() => {
    const dates = [...document.querySelectorAll('#downloads-table tbody td:nth-child(4)')].map(cell => cell.textContent);
    return !!dates[0] && dates.at(-1) === '' && !dates.slice(dates.indexOf('')).some(Boolean);
  })()`);
  if (!incompleteLast) throw new Error("Downloads without a completion date must sort after dated downloads.");
  await click("#nav-settings");
  await click("#settings-tab-remote");
  await waitFor("Boolean(document.querySelector('#remote-url'))", "Remote pairing controls");
  await input("#remote-url", remote.url);
  await input("#remote-label", "Demo server");
  await evaluate("document.querySelector('#remote-label').focus()");
  await evaluate("window.putio.saveSettings({})");
  await new Promise(resolve => setTimeout(resolve, 500));
  const draftStable = await evaluate<boolean>(`document.querySelector('#remote-details').open && document.querySelector('#remote-label').value === 'Demo server' && document.activeElement.id === 'remote-label'`);
  if (!draftStable) throw new Error("Settings draft, disclosure, or focus changed during a snapshot.");
  await input("#remote-token", remote.token);
  await click("#remote-save");
  await waitFor("document.querySelector('#notice')?.textContent.includes('connection saved')", "remote configuration");
  const redacted = await evaluate<boolean>(`window.putio.getRemoteConnection().then(c => !('token' in c) && c.hasCredential)`);
  if (!redacted) throw new Error("Remote credential was exposed by the bridge.");
  const otherClient = new RemoteEngine(remote);
  await otherClient.execute("selectDownloadRoot", ["fixture"]);
  await otherClient.execute("saveSettings", [{ parallelDownloads: 3, autoDownloadInterval: 240, deleteAfterDownload: true }]);
  const remoteDirectory = (await otherClient.getSnapshot()).settings.downloadDirectory;
  await click("#settings-tab-connections");
  await evaluate(`(() => { const select = document.querySelector('#settings-engine'); select.value = 'remote'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor("document.querySelector('#engine-status')?.textContent.includes('Remote · Online')", "remote connection");
  const remoteMove = await evaluate<boolean>(`(async () => {
    if (!(await window.putio.getState()).fileMovesSupported) return false;
    const rejected = await window.putio.moveFile("2", "40").then(() => false, error => error.message.includes("could not move"));
    await window.putio.moveFile("2", "31");
    const moved = (await window.putio.listFiles("31")).some(file => file.id === "2");
    await window.putio.moveFile("2", "1");
    return rejected && moved && (await window.putio.listFiles("1")).some(file => file.id === "2");
  })()`);
  if (!remoteMove) throw new Error("Remote file move did not update the fixture listings.");
  await capture("general-remote-connected");
  await click("#settings-tab-remote");
  if (!await evaluate<boolean>("Boolean(document.querySelector('#remote-details')?.open)")) {
    await click("#remote-details summary");
  }
  await input("#remote-token", "");
  await waitFor("document.querySelector('#remote-details')?.open && document.querySelector('#remote-token')?.value === ''", "blank credential in remote details");
  await documentationCapture("07-remote-connection");
  await click("#settings-tab-remote");
  await waitFor("Boolean(document.querySelector('#settings-root option[value=fixture]'))", "remote root");
  const remoteStage = await evaluate<boolean>(`(() => { const root = document.querySelector('#settings-staging-directory'); return !!root && root.readOnly && !document.querySelector('#settings-staging-browse') && !document.querySelector('#settings-stage-downloads').checked; })()`);
  if (!remoteStage) throw new Error("Remote staging root must be read-only and disabled by default.");
  await waitFor(`document.querySelector('#settings-directory')?.value === ${JSON.stringify(remoteDirectory)} && document.querySelector('#settings-parallel')?.value === '3' && document.querySelector('#settings-interval')?.value === '240' && document.querySelector('#settings-delete-after')?.checked`, "settings saved by another client before connecting");
  await input("#settings-parallel", "5");
  await click("#settings-keep-after");
  await otherClient.execute("saveSettings", [{ autoDownloadInterval: 360 }]);
  await waitFor(`document.querySelector('#settings-interval')?.value === '360'`, "live settings update from another client");
  if (!await evaluate<boolean>(`document.querySelector('#settings-parallel')?.value === '5' && document.querySelector('#settings-keep-after')?.checked`)) throw new Error("An incoming settings update discarded the local draft.");
  await click("#settings-save");
  await waitFor(`document.querySelector('#notice')?.textContent.includes('Settings saved.')`, "edited remote settings saved");
  const sharedSettings = (await otherClient.getSnapshot()).settings;
  await otherClient.close();
  if (sharedSettings.parallelDownloads !== 5 || sharedSettings.deleteAfterDownload || sharedSettings.autoDownloadInterval !== 360) throw new Error("Saving settings did not preserve the other client's change.");
  await click("#settings-use-root");
  await waitFor("document.querySelector('#notice')?.textContent.includes('destination saved')", "remote destination");
  await documentationCapture("08-remote-download-root", 1300);
  const remoteOpen = await evaluate<boolean>("window.putio.openDownloadDirectory().then(() => false, e => /Remote server/.test(e.message))");
  if (!remoteOpen) throw new Error("Remote folder opening was not rejected.");
  const staleRejected = await evaluate<boolean>(`(async () => {
    const pending = window.putio.getState().then(() => false, () => true);
    await window.putio.selectEngine('local');
    return pending;
  })()`);
  if (!staleRejected) throw new Error("Delayed remote snapshot was accepted after switching to Local.");
  await click("#settings-tab-connections");
  await evaluate(`(() => { const select = document.querySelector('#settings-engine'); select.value = 'remote'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor("document.querySelector('#engine-status')?.textContent.includes('Remote · Online')", "remote reconnect");
  await click("#settings-tab-remote");
  await waitFor(`document.querySelector('#settings-parallel')?.value === '5' && document.querySelector('#settings-interval')?.value === '360' && document.querySelector('#settings-keep-after')?.checked`, "saved settings after remote reconnect");
  await click("#settings-tab-connections");
  await evaluate(`(() => { const select = document.querySelector('#settings-engine'); select.value = 'local'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor("document.querySelector('#engine-status')?.textContent.includes('Local · Online')", "return to local");
  await waitFor("document.querySelector('#connection-status')?.textContent.includes('Connected')", "local account preserved");
  await click("#settings-tab-local");
  await waitFor(`document.querySelector('#settings-parallel')?.value === '1' && document.querySelector('#settings-interval')?.value === '60'`, "Local retains its own settings");
  const concurrentSelection = await evaluate<boolean>(`Promise.all([window.putio.selectEngine('remote'), window.putio.selectEngine('local')]).then(() => window.putio.getState()).then(s => s.target?.mode === 'local' && s.hasToken)`);
  if (!concurrentSelection) throw new Error("Concurrent engine selections did not retain the last requested target.");
  await evaluate("delete navigator.clipboard; delete window.__copySmoke");
  if (window.isVisible()) throw new Error("Smoke window must remain hidden.");
}
