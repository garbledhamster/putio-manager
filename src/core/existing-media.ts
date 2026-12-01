import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ensureSafeDirectory, samePath } from "./downloads";
import { safeName } from "./rules";
import { captureLibraryFile, verifyLibraryFile, type LibraryCopy } from "./library-version-detection";
import { isMediaVideo, planMedia, searchMedia } from "./media-metadata";
import { writeMediaNfo, companionProof } from "./media-files";
import { collectSubtitles } from "./media-subtitles";
import { isMediaLanguage, type MediaProviderInput } from "../media";
import type { ExistingMediaLocation, ExistingMediaListing, ExistingMediaPreviewInput, ExistingMediaPreview, ExistingMediaApply, ExistingMediaOperation } from "../existing-media";

type Prepared = { input: ExistingMediaPreviewInput; root: string; rootIdentity: { dev: string; ino: string }; source: LibraryCopy; destination: string; nfo: {path:string; contents:string}[]; companions: {from:string; to:string; proof: Awaited<ReturnType<typeof companionProof>>}[]; preview: ExistingMediaPreview };
export type ExistingMediaReceipt = ExistingMediaOperation & { fingerprint: string; prepared: Prepared };
type Context = { root: (id: string) => Promise<string>; providers: () => MediaProviderInput; fetcher: typeof fetch; signal: AbortSignal; receipts: () => Record<string, ExistingMediaReceipt>; persist: () => Promise<void>; claim: (paths: string[]) => Promise<() => void> };
const parts = (relative: unknown, allowEmpty = false): string[] => {
  if (typeof relative !== "string" || relative.length > 4096 || path.isAbsolute(relative) || /^[a-z]:/i.test(relative)) throw new Error("Invalid library path.");
  if (!relative && allowEmpty) return [];
  const result = relative.split(/[\\/]/);
  if (!result.length || result.some(p => !p || p === "." || p === ".." || safeName(p) !== p)) throw new Error("Invalid library path.");
  return result;
};
const exists = async (file:string) => fs.lstat(file).then(() => true, (e:NodeJS.ErrnoException) => { if (e.code === "ENOENT") return false; throw e; });
async function checkExistingParents(root: string, file: string): Promise<void> {
  const relative = path.relative(root, path.dirname(file));
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (!await exists(current)) return;
    await ensureSafeDirectory(root, current, false);
  }
}
async function matchesMetadata(root: string, file: string, contents: string): Promise<boolean> {
  await ensureSafeDirectory(root, path.dirname(file), false);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({bigint:true});
    const current = await fs.lstat(file,{bigint:true});
    if (!opened.isFile() || !current.isFile() || current.isSymbolicLink() || opened.dev !== current.dev || opened.ino !== current.ino || opened.size > 1024n * 1024n) return false;
    const actual = await handle.readFile("utf8");
    const after = await fs.lstat(file,{bigint:true});
    await ensureSafeDirectory(root, path.dirname(file), false);
    return after.isFile() && !after.isSymbolicLink() && after.dev === opened.dev && after.ino === opened.ino && actual === contents;
  } finally { await handle.close(); }
}
function suggestionRoot(root: string, kind: "movie" | "episode"): string {
  const basename = path.basename(root).toLowerCase();
  if (kind === "movie") return basename === "movies" ? root : path.join(root, "Movies");
  return basename === "tv shows" || basename === "tv" ? root : path.join(root, "TV Shows");
}
function validOperationId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9._:-]{1,128}$/.test(value) && !["__proto__", "prototype", "constructor"].includes(value);
}
const suffixPattern = /^\.(?:nfo|(?:(?:[a-z]{2,3}(?:-[a-z0-9]{2,8})?)(?:\.(?:forced|sdh|cc|alternate [2-9]))*(?:\.os-\d+)?\.)?(?:srt|ass|ssa|vtt|sub|idx))$/i;

export class ExistingMediaManager {
  private previews = new Map<string, Prepared>();
  constructor(private context: Context) {}
  private async root(id: unknown) { if (typeof id !== "string") throw new Error("Invalid library root."); const root = await this.context.root(id); await ensureSafeDirectory(root,root,false); return root; }
  async list(value: unknown): Promise<ExistingMediaListing> {
    if (!value || typeof value !== "object") throw new Error("Invalid library location.");
    const input = value as ExistingMediaLocation, root = await this.root(input.rootId), rel = parts(input.relativePath, true), dir = path.join(root,...rel);
    await ensureSafeDirectory(root,dir,false);
    const entries: ExistingMediaListing["entries"] = [];
    let examined = 0, incomplete = false;
    for await (const entry of await fs.opendir(dir)) {
      if (++examined > 5000 || entries.length >= 500) { incomplete = true; break; }
      if (!entry.isSymbolicLink() && (entry.isDirectory() || (entry.isFile() && isMediaVideo(entry.name))))
        entries.push({name:entry.name,relativePath:path.join(...rel,entry.name),kind:entry.isDirectory()?"directory":"video"});
    }
    entries.sort((a,b) => a.name.localeCompare(b.name));
    return {rootId:input.rootId,relativePath:rel.join(path.sep),entries,incomplete};
  }
  async preview(value: unknown): Promise<ExistingMediaPreview> {
    if (!value || typeof value !== "object") throw new Error("Invalid media preview.");
    const input = value as ExistingMediaPreviewInput;
    if (typeof input.writeMetadata !== "boolean" || !Array.isArray(input.languages) || input.languages.length > 10 || input.languages.some(l => !isMediaLanguage(l)) || new Set(input.languages).size !== input.languages.length) throw new Error("Invalid media options.");
    const root = await this.root(input.rootId), sourcePath = path.join(root,...parts(input.relativePath));
    if (!isMediaVideo(sourcePath)) throw new Error("Choose a video file.");
    const proof = await captureLibraryFile(root,sourcePath,this.context.signal), source = {root,path:sourcePath,proof};
    let matches: Awaited<ReturnType<typeof searchMedia>> = {identities:[]}; let message:string|undefined;
    let confirmedIdentity: ExistingMediaPreviewInput["identity"];
    if (input.identity !== undefined || input.discoveryToken !== undefined || input.candidate !== undefined) {
      const discovery = typeof input.discoveryToken === "string" ? this.previews.get(input.discoveryToken) : undefined;
      const candidate = Number.isInteger(input.candidate) ? discovery?.preview.candidates[input.candidate!] : undefined;
      if (!discovery || !candidate || !samePath(discovery.source.path,sourcePath) || !samePath(discovery.root,root) || JSON.stringify(discovery.source.proof) !== JSON.stringify(proof) || (input.identity && JSON.stringify(input.identity) !== JSON.stringify(candidate.identity))) throw new Error("Choose a match from a current discovery preview.");
      confirmedIdentity = candidate.identity;
    }
    const provider = this.context.providers();
    if (input.query !== undefined && (typeof input.query !== "string" || !input.query.trim() || input.query.length > 180 || /[\\/\x00-\x1f]/.test(input.query))) throw new Error("Invalid search title.");
    if (input.kind !== undefined && input.kind !== "movie" && input.kind !== "episode") throw new Error("Invalid media kind.");
    let searchName = path.basename(sourcePath);
    if (input.query) {
      if (input.kind === "episode") {
        if (!Number.isInteger(input.season) || input.season! < 0 || input.season! > 999 || !Number.isInteger(input.episode) || input.episode! < 1 || input.episode! > 999) throw new Error("Enter a season and episode.");
        searchName = `${input.query} S${String(input.season).padStart(2,"0")}E${String(input.episode).padStart(2,"0")}.mkv`;
      } else searchName = `${input.query}.mkv`;
    }
    if (provider.tmdbToken) { try { matches = await searchMedia(searchName,provider.tmdbToken,this.context.fetcher,this.context.signal); } catch { message = "Metadata lookup failed. You can still rename the file."; } }
    else message = "Configure a metadata provider to search for a match.";
    const candidates = matches.identities.map(identity => ({identity,relativePath:path.relative(root,planMedia(suggestionRoot(root,identity.kind),path.basename(sourcePath),identity).destination)}));
    let destination = sourcePath;
    if (input.destinationRelativePath !== undefined) { destination = path.join(root,...parts(input.destinationRelativePath)); if (path.extname(destination).toLowerCase() !== path.extname(sourcePath).toLowerCase()) throw new Error("The video extension must remain unchanged."); }
    const plan = confirmedIdentity ? planMedia(suggestionRoot(root,confirmedIdentity.kind),path.basename(sourcePath),confirmedIdentity) : undefined;
    if ((input.writeMetadata || input.languages.length) && !plan) throw new Error("Choose a confirmed media match.");
    const nfo = input.writeMetadata && plan ? [{path:path.join(path.dirname(destination),`${path.parse(destination).name}.nfo`),contents:plan.nfo.at(-1)!.contents}] : [];
    if (input.writeMetadata && confirmedIdentity?.kind === "episode" && plan && samePath(path.dirname(destination),path.dirname(plan.destination))) nfo.unshift(plan.nfo[0]);
    const companions: Prepared["companions"] = [];
    if (!samePath(sourcePath,destination)) {
      const oldBase = path.parse(sourcePath).name, newBase = path.parse(destination).name;
      let count = 0, matchingVideos = 0;
      const sourceEntries: string[] = [];
      for await (const entry of await fs.opendir(path.dirname(sourcePath))) {
        if (++count > 5000) throw new Error("The folder is too large to safely identify companion files.");
        if (entry.isFile() && isMediaVideo(entry.name) && path.parse(entry.name).name.toLowerCase() === oldBase.toLowerCase()) matchingVideos++;
        sourceEntries.push(entry.name);
      }
      if (matchingVideos !== 1) throw new Error("Companion files are ambiguous because videos share a basename.");
      for (const item of sourceEntries) {
        if (!item.startsWith(`${oldBase}.`)) continue;
        const suffix = item.slice(oldBase.length); if (!suffixPattern.test(suffix)) continue;
        const from = path.join(path.dirname(sourcePath),item), to = path.join(path.dirname(destination),newBase+suffix);
        companions.push({from,to,proof:await companionProof(root,from)});
      }
    }
    const collisions:string[] = [];
    for (const target of [destination,...companions.map(c=>c.to),...nfo.map(item=>item.path)]) await checkExistingParents(root,target);
    for (const target of [...(!samePath(sourcePath,destination)?[destination]:[]),...companions.map(c=>c.to)]) if (await exists(target)) collisions.push(path.relative(root,target));
    for (const item of nfo) if (await exists(item.path)) {
      if (!await matchesMetadata(root,item.path,item.contents).catch(() => false)) collisions.push(path.relative(root,item.path));
    }
    if (!(await verifyLibraryFile(source,this.context.signal))) throw new Error("Media file changed; preview again.");
    const preview:ExistingMediaPreview = {token:randomUUID(),currentPath:sourcePath,currentRelativePath:path.relative(root,sourcePath),destinationRelativePath:path.relative(root,destination),candidates,...(matches.recommended !== undefined ? {recommended:matches.recommended}:{}),metadataPaths:nfo.map(n=>path.relative(root,n.path)),companions:companions.map(c=>path.relative(root,c.from)),collisions,...(message?{message}:{})};
    if (this.previews.size >= 64) this.previews.delete(this.previews.keys().next().value!);
    const rootStat = await fs.stat(root,{bigint:true});
    this.previews.set(preview.token,{input:{...structuredClone(input),identity:confirmedIdentity},root,rootIdentity:{dev:String(rootStat.dev),ino:String(rootStat.ino)},source,destination,nfo,companions,preview}); return structuredClone(preview);
  }
  async apply(value: unknown): Promise<ExistingMediaOperation> {
    if (!value || typeof value !== "object") throw new Error("Invalid media operation.");
    const {operationId,previewToken} = value as ExistingMediaApply;
    if (!validOperationId(operationId) || typeof previewToken !== "string") throw new Error("Invalid media operation.");
    const receipts = this.context.receipts();
    const old = Object.hasOwn(receipts,operationId) ? receipts[operationId] : undefined;
    if (old && old.fingerprint !== previewToken) throw new Error("Operation ID already belongs to another preview.");
    if (old?.status === "complete" && !Object.values(old.subtitles ?? {}).some(x => x.status !== "complete")) return this.publicReceipt(old);
    const p = old?.prepared ?? this.previews.get(previewToken); if (!p) throw new Error("Preview expired; preview again.");
    if (!old && Object.keys(this.context.receipts()).length >= 10000) throw new Error("Operation receipt limit reached; existing recovery records were preserved.");
    if (p.preview.collisions.length) throw new Error("Resolve the destination conflicts before applying.");
    const release = await this.context.claim([p.source.path,p.destination,...p.nfo.map(n=>n.path),...p.companions.flatMap(c=>[c.from,c.to])]);
    try {
      const checkRoot = async () => { const root = await this.root(p.input.rootId), stat = await fs.stat(root,{bigint:true}); if (!samePath(root,p.root) || String(stat.dev) !== p.rootIdentity.dev || String(stat.ino) !== p.rootIdentity.ino) throw new Error("Library volume changed."); };
      await checkRoot();
      const receipt:ExistingMediaReceipt = old ?? {operationId,status:"in-progress",fingerprint:previewToken,prepared:p};
      receipt.status = "in-progress"; delete receipt.message;
      this.context.receipts()[operationId] = receipt; await this.context.persist();
      const verifyAt = async (file:string) => verifyLibraryFile({...p.source,path:file},this.context.signal);
      const verify = async () => { await checkRoot(); if (!(await verifyAt(await exists(p.source.path) ? p.source.path : p.destination))) throw new Error("Media file changed; preview again."); };
      try {
        if (!old) {
          await checkRoot();
          if (!(await verifyAt(p.source.path))) throw new Error("Media file changed; preview again.");
          for (const target of [p.destination, ...p.companions.map(c => c.to), ...p.nfo.map(item => item.path)]) await checkExistingParents(p.root, target);
          if (!samePath(p.source.path, p.destination) && await exists(p.destination)) throw new Error("Destination is occupied.");
          for (const companion of p.companions) {
            if (JSON.stringify(await companionProof(p.root, companion.from)) !== JSON.stringify(companion.proof) || await exists(companion.to)) throw new Error("A companion changed or its destination is occupied.");
          }
          await checkRoot();
          if (!(await verifyAt(p.source.path))) throw new Error("Media file changed; preview again.");
        } else {
          await verify();
        }
        for (const item of p.nfo) {
          const movedMetadata = p.companions.find(companion => samePath(companion.to, item.path));
          if (movedMetadata) {
            const current = await exists(movedMetadata.from) ? movedMetadata.from : movedMetadata.to;
            if (!await matchesMetadata(p.root, current, item.contents).catch(() => false)) throw new Error("Existing metadata conflicts with the selected match.");
          }
          if (await exists(item.path) && !await matchesMetadata(p.root, item.path, item.contents).catch(() => false)) throw new Error("Metadata destination is occupied.");
        }
        if (!samePath(p.source.path,p.destination)) {
          await ensureSafeDirectory(p.root,path.dirname(p.destination)); await verify();
          const sourceExists = await exists(p.source.path), destinationExists = await exists(p.destination);
          if (destinationExists && !(await verifyAt(p.destination))) throw new Error("Destination is occupied.");
          if (!destinationExists) { if (!sourceExists) throw new Error("Media source is missing."); await fs.link(p.source.path,p.destination); }
          if (!(await verifyAt(p.destination))) throw new Error("Destination changed.");
          for (const c of p.companions) {
            const from = await exists(c.from), to = await exists(c.to);
            const matches = async (file:string) => JSON.stringify(await companionProof(p.root,file)) === JSON.stringify(c.proof);
            if (from && !(await matches(c.from))) throw new Error("A companion changed.");
            if (to && !(await matches(c.to))) throw new Error("Companion destination is occupied.");
            if (!to) { if (!from) throw new Error("A companion is missing."); await fs.link(c.from,c.to); }
            if (!(await matches(c.to))) throw new Error("A companion changed.");
          }
          await verify();
          for (const c of p.companions) if (await exists(c.from)) { if (JSON.stringify(await companionProof(p.root,c.from)) !== JSON.stringify(c.proof) || JSON.stringify(await companionProof(p.root,c.to)) !== JSON.stringify(c.proof)) throw new Error("A companion changed."); await fs.unlink(c.from); }
          if (await exists(p.source.path)) { if (!(await verifyAt(p.source.path)) || !(await verifyAt(p.destination))) throw new Error("Media file changed."); await fs.unlink(p.source.path); }
        }
        await writeMediaNfo(p.root,p.nfo,verify);
        if (p.input.identity && p.input.languages.length) {
          const key = this.context.providers().openSubtitlesKey;
          receipt.subtitles ??= {};
          for (const language of p.input.languages) {
            if (receipt.subtitles[language]?.status === "complete") continue;
            const result = key ? await collectSubtitles({videoPath:p.destination,root:p.root,originalName:path.basename(p.destination),identity:p.input.identity,languages:[language],apiKey:key,fetcher:this.context.fetcher,signal:this.context.signal,beforePublish:verify}) : {[language]:{status:"unavailable" as const,saved:0,message:"Configure a subtitle provider."}};
            Object.assign(receipt.subtitles,result); await this.context.persist();
          }
        }
        receipt.destinationRelativePath = path.relative(p.root, p.destination);
        receipt.metadataPaths = p.nfo.map(item => path.relative(p.root, item.path));
        receipt.status = "complete";
      } catch { receipt.status = "needs-review"; delete receipt.destinationRelativePath; delete receipt.metadataPaths; receipt.message = "The operation was interrupted or a file changed. Inspect the original and destination before retrying."; }
      await this.context.persist(); this.previews.delete(previewToken); return this.publicReceipt(receipt);
    } finally { release(); }
  }
  get(value: unknown): ExistingMediaOperation | null { if (!validOperationId(value)) throw new Error("Invalid operation ID."); const receipts = this.context.receipts(); const receipt = Object.hasOwn(receipts,value) ? receipts[value] : undefined; return receipt ? this.publicReceipt(receipt) : null; }
  private publicReceipt(receipt:ExistingMediaReceipt): ExistingMediaOperation { const {fingerprint,prepared,...result} = receipt; if (result.status === "in-progress") return {...result,status:"needs-review",message:"The operation was interrupted. Retry the same operation to reconcile its files."}; return structuredClone(result); }
}
