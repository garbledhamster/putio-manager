import { createServer, Server } from "node:http";
import { createHash } from "node:crypto";

export const libraryFixtureBytes = "generated library duplicate";
const libraryFixtureFile = {
  id: 17, parent_id: 0, name: "Library.Signal.2024.1080p.mkv", size: Buffer.byteLength(libraryFixtureBytes),
  file_type: "FILE", content_type: "video/x-matroska",
  sha1: createHash("sha1").update(libraryFixtureBytes).digest("hex"),
};

export const mediaFixtureTransport: typeof fetch = async (input, init) => {
  const address = new URL(input instanceof Request ? input.url : String(input));
  if (address.hostname === "api.themoviedb.org") {
    if (address.pathname === "/3/authentication") {
      const accepted = new Headers(init?.headers).get("Authorization") === "Bearer generated-metadata-key";
      return accepted ? Response.json({ success: true }) : Response.json({ success: false }, { status: 401 });
    }
    if (address.pathname === "/3/search/movie" && address.searchParams.get("query")?.toLowerCase() === "harbor signal")
      return Response.json({ results: [{ id: 833900, title: "Harbor Signal", release_date: "2024-08-01" }] });
    if (address.pathname === "/3/search/tv" && address.searchParams.get("query")?.toLowerCase() === "signal station")
      return Response.json({ results: [{ id: 833901, name: "Signal Station", first_air_date: "2023-01-01" }] });
    if (address.pathname === "/3/tv/833901/season/1/episode/2")
      return Response.json({ id: 833902, name: "The Arrival", season_number: 1, episode_number: 2 });
    return Response.json({ results: [] });
  }
  if (address.hostname === "api.opensubtitles.com" && address.pathname === "/api/v1/subtitles" && address.searchParams.get("tmdb_id") === "11") {
    return new Headers(init?.headers).get("Api-Key") ? Response.json({ data: [], total_count: 0 }) : new Response(null, { status: 401 });
  }
  if (address.hostname === "api.opensubtitles.com") {
    if (address.pathname.endsWith("/subtitles")) {
      const language = address.searchParams.get("languages");
      if (language !== "en") return Response.json({ data: [] });
      const tv = address.searchParams.has("parent_tmdb_id");
      return Response.json({ data: [{ attributes: { language, foreign_parts_only: false, moviehash_match: true, feature_details: tv ? { parent_tmdb_id: 833901, tmdb_id: 833902, season_number: 1, episode_number: 2 } : { tmdb_id: 833900, year: 2024 }, files: [{ file_id: 411, file_name: "fixture.srt" }] } }] });
    }
    if (address.pathname.endsWith("/download")) return Response.json({ link: "https://dl.opensubtitles.com/generated.srt" });
  }
  if (address.hostname === "dl.opensubtitles.com") return new Response("1\n00:00:01,000 --> 00:00:02,000\nGenerated subtitle\n");
  if (address.protocol !== "http:" || address.hostname !== "127.0.0.1") throw new Error("Unexpected generated media fixture address.");
  return fetch(input, init);
};

const recoveryAttempts = new Map<string, number>();
let allowWaitingSuccess = false;
const folderDeletes = new Map<string, number>();
const transferParents: string[] = [];
export function submittedTransferParents(): readonly string[] { return transferParents; }
export function folderDeleteCount(id: string): number { return folderDeletes.get(id) ?? 0; }
export function releaseWaitingFixture(): void { allowWaitingSuccess = true; }
export async function startFixture(): Promise<{
  server: Server;
  base: string;
}> {
  let sampleParent = 1;
  const destinationFolders = [
    { id: 30, parent_id: 0, name: "Projects" },
    { id: 31, parent_id: 30, name: "Finished" },
    ...Array.from({ length: 9 }, (_, index) => ({ id: 40 + index, parent_id: 30, name: `Project folder ${index + 1}` })),
  ].map(folder => ({ ...folder, size: 0, file_type: "FOLDER", content_type: "application/x-directory" }));
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    const send = (value: unknown) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(value));
    };
    if (/^\/recovery-blob\/(7|8|9|10|11)$/.test(url.pathname)) {
      const id = url.pathname.split("/").pop()!;
      const attempt = (recoveryAttempts.get(id) ?? 0) + 1;
      recoveryAttempts.set(id, attempt);
      if (id === "7" && allowWaitingSuccess) {
        res.writeHead(200, { "content-length": "4" }); res.end("data");
      } else if ((id === "8" || id === "9") && attempt > 1) {
        // Hold the real HTTP headers until cancellation aborts the request.
        req.on("close", () => res.destroy());
      } else {
        res.writeHead(503, { "retry-after": id === "8" || id === "9" ? "1" : "3600" }); res.end();
      }
      return;
    }
    if (url.pathname === "/unknown-blob") { res.end("data"); return; }
    if (url.pathname === "/blob") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      let n = 0;
      const t = setInterval(() => {
        if (res.destroyed || n++ > 30) {
          clearInterval(t);
          res.end();
        } else res.write(Buffer.alloc(8192));
      }, 100);
      return;
    }
    if (req.headers.authorization !== "Bearer fixture-token") {
      res.writeHead(401);
      res.end();
      return;
    }
    const file = {
      id: 2,
      parent_id: sampleParent,
      name: "example-data.bin",
      size: 253952,
      file_type: "FILE",
      content_type: "application/octet-stream",
    };
    const folder = {
      id: 1,
      parent_id: 0,
      name: "Demo downloads",
      size: 0,
      file_type: "FOLDER",
      content_type: "application/x-directory",
    };
    const address = server.address();
    const root = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    const recoveryFile = url.pathname.match(/^\/v2\/files\/(7|8|9|10|11)(\/url)?$/);
    if (recoveryFile) {
      const id = Number(recoveryFile[1]);
      if (recoveryFile[2]) send({ url: root + `/recovery-blob/${id}` });
      else send({ file: { id, parent_id: 0, name: `recovery-${id}.bin`, size: 4, file_type: "FILE", content_type: "application/octet-stream" } });
      return;
    }
    const pendingFile = url.pathname.match(/^\/v2\/files\/(13|14|23|24)(\/url)?$/);
    if (pendingFile) {
      const id = Number(pendingFile[1]);
      if (pendingFile[2]) send({ url: root + "/unknown-blob" });
      else if (id < 20) send({ file: { id, parent_id: id + 10, name: `folder-pending-${id}.bin`, size: 4, file_type: "FILE", content_type: "application/octet-stream" } });
      else send({ file: { id, parent_id: 0, name: `pending-folder-${id}`, size: 0, file_type: "FOLDER", content_type: "application/x-directory" } });
      return;
    }
    switch (url.pathname) {
      case "/v2/account/info":
        send({ status: "OK", info: { user_id: 12345 } });
        break;
      case "/v2/files/list": {
        const parent = url.searchParams.get("parent_id");
        const mediaScenario = process.argv.includes("--media-only") ? [libraryFixtureFile] : [];
        send({ files: [folder, file, ...destinationFolders, ...mediaScenario].filter(item => String(item.parent_id) === parent) });
        break;
      }
      case "/v2/files/move": {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", chunk => { body += chunk; });
        req.on("end", () => {
          const form = new URLSearchParams(body);
          const id = form.get("file_ids");
          const parent = form.get("parent_id");
          const moveSample = req.method === "POST" && id === "2" && (parent === "1" || parent === "31");
          const moveFolder = req.method === "POST" && id === "31" && (parent === "0" || parent === "30");
          if (moveSample) sampleParent = Number(parent);
          if (moveFolder) destinationFolders.find(folder => folder.id === 31)!.parent_id = Number(parent);
          const accepted = moveSample || moveFolder;
          send({ status: "OK", errors: accepted ? [] : [{ error_type: "INVALID_MOVE", id: 2, name: file.name, status_code: 400 }] });
        });
        break;
      }
      case "/v2/files/2":
        send({ file });
        break;
      case "/v2/files/15":
        send({ file: { id: 15, parent_id: 0, name: "Harbor.Signal.2024.mkv", size: 4, file_type: "FILE", content_type: "video/x-matroska" } });
        break;
      case "/v2/files/15/url":
        send({ url: root + "/unknown-blob" });
        break;
      case "/v2/files/17":
        send({ file: libraryFixtureFile });
        break;
      case "/v2/files/6":
        send({ file: { id: 6, parent_id: 0, name: "finalizing.bin", size: 4, file_type: "FILE", content_type: "application/octet-stream" } });
        break;
      case "/v2/files/6/url":
        send({ url: root + "/unknown-blob" });
        break;
      case "/v2/files/5":
        send({ file: { id: 5, parent_id: 0, name: "cleanup.bin", size: 4, file_type: "FILE", content_type: "application/octet-stream" } });
        break;
      case "/v2/files/5/url":
        send({ url: root + "/unknown-blob" });
        break;
      case "/v2/files/delete": {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", chunk => { body += chunk; });
        req.on("end", () => {
          const id = new URLSearchParams(body).get("file_ids");
          if (id === "23" || id === "24") folderDeletes.set(id, (folderDeletes.get(id) ?? 0) + 1);
          if (id === "12") {
            res.writeHead(503); res.end();
          } else setTimeout(() => send({ status: "OK" }), 1200);
        });
        break;
      }
      case "/v2/files/12":
        send({ file: { id: 12, parent_id: 0, name: "cleanup-warning.bin", size: 4, file_type: "FILE", content_type: "application/octet-stream" } });
        break;
      case "/v2/files/12/url":
        send({ url: root + "/unknown-blob" });
        break;
      case "/v2/files/4":
        send({ file: { id: 4, parent_id: 0, name: "mismatch.bin", size: 8, file_type: "FILE", content_type: "application/octet-stream" } });
        break;
      case "/v2/files/4/url":
        send({ url: root + "/unknown-blob" });
        break;
      case "/v2/files/3":
        send({ file: { id: 3, parent_id: 0, name: "unknown.bin", file_type: "FILE", content_type: "application/octet-stream" } });
        break;
      case "/v2/files/3/url":
        send({ url: root + "/unknown-blob" });
        break;
      case "/v2/files/1":
        send({ file: folder });
        break;
      case "/v2/files/2/url":
        send({ url: root + "/blob" });
        break;
      case "/v2/transfers/add": {
        const chunks: Buffer[] = [];
        req.on("data", chunk => chunks.push(chunk));
        req.on("end", () => {
          transferParents.push(new URLSearchParams(Buffer.concat(chunks).toString()).get("save_parent_id") ?? "");
          send({ status: "OK" });
        });
        break;
      }
      case "/v2/transfers/list":
        send({
          transfers: [{ id: 3, name: "Generated example transfer", status: "DOWNLOADING" }, { id: 16, file_id: 15, name: "Harbor Signal fixture", status: "COMPLETED" }],
        });
        break;
      case "/v2/zips/create":
        send({ zip_id: 4 });
        break;
      case "/v2/zips/4":
        send({ zip_status: "DONE", missing_files: [], size: 253952, url: root + "/blob" });
        break;
      default:
        send({ status: "OK" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Fixture failed");
  return { server, base: `http://127.0.0.1:${address.port}/v2/` };
}
