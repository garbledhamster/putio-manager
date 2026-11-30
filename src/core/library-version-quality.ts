import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';

export interface LibraryTrack {
  codec: string;
  language: string;
  channels?: number;
  forced: boolean;
  hearingImpaired: boolean;
  visualImpaired: boolean;
}
export interface LibraryVideoProfile {
  width: number;
  height: number;
  durationSeconds: number;
  videoCodec: string;
  pixelFormat: string;
  colorTransfer: string;
  audio: LibraryTrack[];
  subtitles: LibraryTrack[];
}
export interface LibraryVersionContext {
  /** Identity and edition must be established separately from stream properties. */
  sameEdition?: boolean;
  /** A trusted digest of the actual video stream, established outside ffprobe. */
  identicalVideo?: boolean;
  suspectedUpscale?: boolean;
  incompatiblePlayback?: boolean;
}
export type LibraryVersionReason = 'probe-unavailable' | 'edition-uncertain' | 'runtime-differs' | 'suspected-upscale' | 'playback-incompatible' | 'video-tradeoff' | 'tracks-differ' | 'higher-resolution' | 'lower-resolution' | 'better-audio' | 'worse-audio' | 'equivalent' | 'quality-uncertain';
export interface LibraryVersionComparison {
  outcome: 'upgrade' | 'existing' | 'review';
  reason: LibraryVersionReason;
  facts: { existingTier?: number; incomingTier?: number; existingDuration?: number; incomingDuration?: number };
}

/** Probe a local regular file only. Limits prevent indefinite or excessive output. */
export async function probeLibraryVideo(file: string, signal?: AbortSignal, executable = process.env.PUTIO_FFPROBE_PATH || 'ffprobe'): Promise<LibraryVideoProfile | undefined> {
  if (!path.isAbsolute(file) || signal?.aborted || /^[a-z][a-z\d+.-]*:\/\//i.test(file)) return undefined;
  try { if (!(await stat(file)).isFile()) return undefined; } catch { return undefined; }
  return new Promise(resolve => {
    let done = false;
    let output = '';
    let bytes = 0;
    let child: ReturnType<typeof spawn>;
    const finish = (value?: LibraryVideoProfile) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (child && child.exitCode === null) child.kill();
      resolve(value);
    };
    const abort = () => finish();
    const timer = setTimeout(abort, 8000);
    try {
      child = spawn(executable, ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_streams', '-show_format', '-of', 'json', '-i', file], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) return abort();
      child.on('error', abort);
      child.stdout!.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) return abort();
        output += chunk.toString('utf8');
      });
      child.on('close', code => {
        if (code !== 0) return finish();
        try { finish(parseProbe(JSON.parse(output))); } catch { finish(); }
      });
    } catch { finish(); }
  });
}

function parseProbe(data: any): LibraryVideoProfile | undefined {
  if (!Array.isArray(data?.streams)) return undefined;
  const videos = data.streams.filter((s: any) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (videos.length !== 1) return undefined;
  const v = videos[0];
  const width = Number(v.width), height = Number(v.height), durationSeconds = Number(data.format?.duration ?? v.duration);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || !Number.isFinite(durationSeconds) || durationSeconds <= 0 || !v.codec_name || !v.pix_fmt) return undefined;
  const tracks = (kind: string): LibraryTrack[] => data.streams.filter((s: any) => s.codec_type === kind).map((s: any) => ({
    codec: String(s.codec_name || 'unknown').toLowerCase(), language: String(s.tags?.language || 'und').toLowerCase(),
    ...(kind === 'audio' && Number.isInteger(s.channels) && s.channels > 0 ? { channels: s.channels } : {}),
    forced: !!s.disposition?.forced, hearingImpaired: !!s.disposition?.hearing_impaired, visualImpaired: !!s.disposition?.visual_impaired,
  }));
  return { width, height, durationSeconds, videoCodec: String(v.codec_name).toLowerCase(), pixelFormat: String(v.pix_fmt).toLowerCase(), colorTransfer: String(v.color_transfer || 'unknown').toLowerCase(), audio: tracks('audio'), subtitles: tracks('subtitle') };
}

// Width plus a minimum height recognizes common 1920x800 crops without promoting narrow upscales.
function tier(p: LibraryVideoProfile): number {
  const w = Math.max(p.width, p.height), h = Math.min(p.width, p.height);
  if (w >= 3840 && h >= 1600) return 2160;
  if (w >= 1920 && h >= 800) return 1080;
  if (w >= 1280 && h >= 534) return 720;
  return 0;
}
function trackKey(t: LibraryTrack): string {
  return [t.language, t.forced, t.hearingImpaired, t.visualImpaired].join('|');
}
function trackSignature(tracks: LibraryTrack[]): string {
  return tracks.map(trackKey).sort().join(';');
}
function fullTrackSignature(tracks: LibraryTrack[]): string {
  return tracks.map(t => `${trackKey(t)}|${t.codec}|${t.channels ?? 0}`).sort().join(';');
}
export function compareLibraryVersions(existing: LibraryVideoProfile | undefined, incoming: LibraryVideoProfile | undefined, context: LibraryVersionContext = {}): LibraryVersionComparison {
  const facts = { existingTier: existing && tier(existing), incomingTier: incoming && tier(incoming), existingDuration: existing?.durationSeconds, incomingDuration: incoming?.durationSeconds };
  const result = (outcome: LibraryVersionComparison['outcome'], reason: LibraryVersionReason): LibraryVersionComparison => ({ outcome, reason, facts });
  if (!existing || !incoming || !facts.existingTier || !facts.incomingTier) return result('review', 'probe-unavailable');
  if (!context.sameEdition) return result('review', 'edition-uncertain');
  if (context.suspectedUpscale) return result('review', 'suspected-upscale');
  if (context.incompatiblePlayback) return result('review', 'playback-incompatible');
  if (Math.abs(existing.durationSeconds - incoming.durationSeconds) > Math.max(5, existing.durationSeconds * 0.005)) return result('review', 'runtime-differs');
  if (existing.videoCodec !== incoming.videoCodec || existing.pixelFormat !== incoming.pixelFormat || existing.colorTransfer !== incoming.colorTransfer || existing.colorTransfer === 'unknown') return result('review', 'video-tradeoff');
  if (!existing.audio.length || !incoming.audio.length || trackSignature(existing.audio) !== trackSignature(incoming.audio) || fullTrackSignature(existing.subtitles) !== fullTrackSignature(incoming.subtitles)) return result('review', 'tracks-differ');
  if (fullTrackSignature(existing.audio) !== fullTrackSignature(incoming.audio)) {
    // A codec change is a compatibility trade-off; more channels on identical video is measurable improvement.
    const a = [...existing.audio].sort((x,y) => trackKey(x).localeCompare(trackKey(y)));
    const b = [...incoming.audio].sort((x,y) => trackKey(x).localeCompare(trackKey(y)));
    if (!context.identicalVideo || a.some((t,i) => t.codec !== b[i].codec || !t.channels || !b[i].channels)) return result('review', 'tracks-differ');
    const better = a.some((t,i) => b[i].channels! > t.channels!), worse = a.some((t,i) => b[i].channels! < t.channels!);
    if (better && !worse) return result('upgrade', 'better-audio');
    if (worse && !better) return result('existing', 'worse-audio');
    return result('review', 'tracks-differ');
  }
  if (facts.incomingTier! > facts.existingTier!) return result('upgrade', 'higher-resolution');
  if (facts.incomingTier! < facts.existingTier!) return result('existing', 'lower-resolution');
  return context.identicalVideo ? result('existing', 'equivalent') : result('review', 'quality-uncertain');
}

function defaultFfmpeg(): string {
  if (process.env.PUTIO_FFMPEG_PATH) return process.env.PUTIO_FFMPEG_PATH;
  const probe = process.env.PUTIO_FFPROBE_PATH;
  if (probe && path.isAbsolute(probe)) return path.join(path.dirname(probe), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  return 'ffmpeg';
}

/** Hash the encoded primary video stream, without decoding or network access. */
export async function fingerprintLibraryVideo(file: string, signal?: AbortSignal, executable = defaultFfmpeg()): Promise<string | undefined> {
  if (!path.isAbsolute(file) || signal?.aborted || /^[a-z][a-z\d+.-]*:\/\//i.test(file)) return undefined;
  try { if (!(await stat(file)).isFile()) return undefined; } catch { return undefined; }
  return new Promise(resolve => {
    let done = false, output = '', size = 0;
    let child: ReturnType<typeof spawn>;
    const finish = (value?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (child && child.exitCode === null) child.kill();
      resolve(value);
    };
    const abort = () => finish();
    const timer = setTimeout(abort, 60000);
    try {
      child = spawn(executable, ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', file, '-map', '0:V:0', '-c', 'copy', '-f', 'hash', '-hash', 'sha256', 'pipe:1'], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) return abort();
      child.on('error', abort);
      child.stdout!.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4096) return abort();
        output += chunk.toString('utf8');
      });
      child.on('close', code => {
        const match = /^SHA256=([0-9a-f]{64})\s*$/i.exec(output);
        finish(code === 0 && match ? match[1].toLowerCase() : undefined);
      });
    } catch { finish(); }
  });
}


/** Decode a short local sample before publishing a candidate as playable. */
export async function checkLibraryPlayback(file: string, signal?: AbortSignal, executable = defaultFfmpeg()): Promise<boolean> {
  if (!path.isAbsolute(file) || signal?.aborted) return false;
  try { if (!(await stat(file)).isFile()) return false; } catch { return false; }
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn> | undefined;
    let settled = false;
    const finish = (passed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (!passed && child?.exitCode === null) child.kill();
      resolve(passed);
    };
    const abort = () => finish(false);
    const timer = setTimeout(abort, 15000);
    try {
      child = spawn(executable, ["-v", "error", "-xerror", "-nostdin", "-protocol_whitelist", "file,pipe", "-i", file,
        "-map", "0:V:0", "-map", "0:a:0", "-t", "2", "-f", "null", "-"],
      { shell: false, windowsHide: true, stdio: "ignore" });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      child.on("error", abort);
      child.on("close", code => finish(code === 0));
    } catch { abort(); }
  });
}

export interface OriginalVideoPrefixOptions {
  transport: typeof fetch;
  filesize: number;
  /** Caller supplies an engine-owned protected directory. */
  temporaryRoot: string;
  signal?: AbortSignal;
  executable?: string;
}

/** Partial input is trusted only for validated non-fragmented fast-start MP4 metadata. */
export async function probeOriginalVideoPrefix(url: string, options: OriginalVideoPrefixOptions): Promise<LibraryVideoProfile | undefined> {
  const limit = 2 * 1024 * 1024;
  if (!Number.isSafeInteger(options.filesize) || options.filesize < 1 || !path.isAbsolute(options.temporaryRoot) || options.signal?.aborted) return undefined;
  let source: URL;
  try {
    source = new URL(url);
    if (source.protocol !== 'https:' || source.username || source.password || source.hash) return undefined;
    if (!(await stat(options.temporaryRoot)).isDirectory()) return undefined;
  } catch { return undefined; }
  const prefixSize = Math.min(options.filesize, limit);
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, 10000);
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let directory: string | undefined;
  let file: string | undefined;
  const abortable = <T>(operation: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    if (controller.signal.aborted) return reject(new Error('aborted'));
    const onAbort = () => reject(new Error('aborted'));
    controller.signal.addEventListener('abort', onAbort, { once: true });
    operation.then(resolve, reject).finally(() => controller.signal.removeEventListener('abort', onAbort));
  });
  try {
    const pending = options.transport(source.href, { method: 'GET', headers: { Range: `bytes=0-${prefixSize - 1}`, 'Accept-Encoding': 'identity' }, redirect: 'error', signal: controller.signal });
    // Cancel a late response if a transport ignores abort.
    pending.then(r => { if (controller.signal.aborted) void r.body?.cancel().catch(() => {}); }, () => {});
    response = await abortable(pending);
    const expected = `bytes 0-${prefixSize - 1}/${options.filesize}`;
    const length = response.headers.get('content-length');
    const encoding = response.headers.get('content-encoding');
    if (response.status !== 206 || response.redirected || (response.url && response.url !== source.href) || response.headers.get('content-range') !== expected || (length !== null && length !== String(prefixSize)) || (encoding && encoding.toLowerCase() !== 'identity') || !response.body) return undefined;
    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const next = await abortable(reader.read());
      if (next.done) break;
      total += next.value.byteLength;
      if (total > prefixSize) return undefined;
      chunks.push(next.value);
    }
    if (total !== prefixSize) return undefined;
    const bytes = Buffer.concat(chunks, total);
    const expectedTracks = prefixSize < options.filesize ? fastStartMp4Tracks(bytes) : undefined;
    if (prefixSize < options.filesize && !expectedTracks) return undefined;
    const fs = await import('node:fs/promises');
    directory = await fs.mkdtemp(path.join(options.temporaryRoot, 'putio-probe-'));
    file = path.join(directory, 'original');
    await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
    const profile = await probeLibraryVideo(file, controller.signal, options.executable);
    if (profile && expectedTracks && (expectedTracks.video !== 1 || profile.audio.length !== expectedTracks.audio || profile.subtitles.length !== expectedTracks.subtitles)) return undefined;
    return profile;
  } catch { return undefined; }
  finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
    controller.abort();
    if (reader) void reader.cancel().catch(() => {});
    else if (response?.body) void response.body.cancel().catch(() => {});
    const fs = await import('node:fs/promises');
    if (file) await fs.unlink(file).catch(() => {});
    if (directory) await fs.rmdir(directory).catch(() => {});
  }
}

interface Mp4TrackCounts { video: number; audio: number; subtitles: number }
/** Reject uncertain structures, fragmentation, unknown tracks and incomplete boxes. */
function fastStartMp4Tracks(buffer: Buffer): Mp4TrackCounts | undefined {
  type Box = { type: string; start: number; end: number };
  const boxes = (start: number, end: number): Box[] | undefined => {
    const result: Box[] = [];
    for (let offset = start; offset < end;) {
      if (end - offset < 8 || result.length >= 10000) return undefined;
      let size = buffer.readUInt32BE(offset), header = 8;
      if (size === 1) {
        if (end - offset < 16) return undefined;
        const large = buffer.readBigUInt64BE(offset + 8);
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
        size = Number(large); header = 16;
      }
      if (!size || size < header || size > end - offset) return undefined;
      result.push({ type: buffer.toString('ascii', offset + 4, offset + 8), start: offset + header, end: offset + size });
      offset += size;
    }
    return result;
  };
  // Parse just complete top-level boxes; mdat can extend past the returned prefix.
  let offset = 0, sawFtyp = false, moov: Box | undefined;
  while (offset + 8 <= buffer.length) {
    let size = buffer.readUInt32BE(offset), header = 8;
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (size === 1) {
      if (offset + 16 > buffer.length) return undefined;
      const large = buffer.readBigUInt64BE(offset + 8);
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
      size = Number(large); header = 16;
    }
    if (!size || size < header) return undefined;
    if (type === 'mdat') break;
    if (size > buffer.length - offset) return undefined;
    if (offset === 0 && type !== 'ftyp') return undefined;
    if (type === 'ftyp') { if (sawFtyp || size < header + 8) return undefined; sawFtyp = true; }
    if (type === 'moov') { if (moov) return undefined; moov = { type, start: offset + header, end: offset + size }; }
    offset += size;
  }
  if (!sawFtyp || !moov) return undefined;
  const children = boxes(moov.start, moov.end);
  if (!children || children.some(b => b.type === 'mvex')) return undefined;
  const counts: Mp4TrackCounts = { video: 0, audio: 0, subtitles: 0 };
  const tracks = children.filter(b => b.type === 'trak');
  if (!tracks.length) return undefined;
  for (const track of tracks) {
    const items = boxes(track.start, track.end);
    const mdias = items?.filter(b => b.type === 'mdia');
    if (!mdias || mdias.length !== 1) return undefined;
    const media = boxes(mdias[0].start, mdias[0].end);
    const handlers = media?.filter(b => b.type === 'hdlr');
    if (!handlers || handlers.length !== 1 || handlers[0].end - handlers[0].start < 12) return undefined;
    const kind = buffer.toString('ascii', handlers[0].start + 8, handlers[0].start + 12);
    if (kind === 'vide') counts.video++;
    else if (kind === 'soun') counts.audio++;
    else if (kind === 'text' || kind === 'sbtl' || kind === 'subt') counts.subtitles++;
    else return undefined;
  }
  return counts;
}
