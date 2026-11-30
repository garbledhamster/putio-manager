import { constants, promises as fs } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { DownloadRecovery, ensureSafeDirectory } from "./downloads";

/** Verify the delivered inode and bytes without following links. */
export async function verifyMediaFile(root: string, file: string, record: DownloadRecovery): Promise<string> {
  const proof = record.finalization;
  if (!proof || proof.phase !== "published" || proof.verification !== "verified") throw new Error("Media file is not verified.");
  await ensureSafeDirectory(root, path.dirname(file), false);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat({ bigint: true });
    const hash = createHash("sha256"); let length = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) { hash.update(chunk); length += chunk.length; }
    const after = await handle.stat({ bigint: true });
    const current = await fs.lstat(file, { bigint: true });
    await ensureSafeDirectory(root, path.dirname(file), false);
    if (!before.isFile() || !after.isFile() || !current.isFile() || current.isSymbolicLink() ||
        [before, after, current].some(s => String(s.dev) !== proof.dev || String(s.ino) !== proof.ino || Number(s.size) !== proof.length) ||
        length !== proof.length || hash.digest("hex") !== proof.sha256) throw new Error("Media file changed; preview again.");
    return `${proof.dev}:${proof.ino}:${proof.length}:${proof.sha256}`;
  } finally { await handle.close(); }
}

export async function publishMediaSidecar(
  root: string,
  destination: string,
  contents: string | Uint8Array,
  beforePublish?: () => Promise<void>,
): Promise<void> {
  const dir = path.dirname(destination);
  await ensureSafeDirectory(root, dir);
  const temp = path.join(dir, `.putio-sidecar-${randomUUID()}.tmp`);
  const handle = await fs.open(temp, "wx", 0o666);
  let owned: { dev: bigint; ino: bigint } | undefined;
  try {
    const stat = await handle.stat({ bigint: true });
    owned = { dev: stat.dev, ino: stat.ino };
    await handle.writeFile(contents);
    await handle.sync();
    await beforePublish?.();
    await ensureSafeDirectory(root, dir, false);
    const current = await fs.lstat(temp, { bigint: true });
    if (!current.isFile() || current.isSymbolicLink() || current.dev !== owned.dev || current.ino !== owned.ino)
      throw new Error("Media sidecar temporary file changed.");
    await fs.link(temp, destination);
  } finally {
    await handle.close();
    if (owned) {
      const current = await fs.lstat(temp, { bigint: true }).catch(() => undefined);
      if (current?.isFile() && !current.isSymbolicLink() && current.dev === owned.dev && current.ino === owned.ino) await fs.unlink(temp);
    }
  }
}

export async function writeMediaNfo(root: string, items: { path: string; contents: string }[], beforePublish?: () => Promise<void>): Promise<void> {
  let occupied: NodeJS.ErrnoException | undefined;
  for (const item of items) {
    try { await publishMediaSidecar(root, item.path, item.contents, beforePublish); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await fs.open(item.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened = await existing.stat({ bigint: true }), current = await fs.lstat(item.path, { bigint: true });
        if (!opened.isFile() || !current.isFile() || current.isSymbolicLink() ||
            opened.dev !== current.dev || opened.ino !== current.ino || opened.size > 1024n * 1024n ||
            await existing.readFile("utf8") !== item.contents) occupied = error as NodeJS.ErrnoException;
      } finally { await existing.close(); }
    }
  }
  if (occupied) throw occupied;
}

export async function companionProof(root: string, file: string): Promise<{ dev: string; ino: string; length: number; sha256: string }> {
  await ensureSafeDirectory(root, path.dirname(file), false);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > 64n * 1024n * 1024n) throw new Error("Media sidecar cannot be verified.");
    const hash = createHash("sha256"); let length = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) { hash.update(chunk); length += chunk.length; }
    const after = await handle.stat({ bigint: true }), current = await fs.lstat(file, { bigint: true });
    if (!current.isFile() || current.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino || before.dev !== current.dev || before.ino !== current.ino || Number(before.size) !== length || Number(after.size) !== length || Number(current.size) !== length) throw new Error("Media sidecar changed.");
    return { dev: String(before.dev), ino: String(before.ino), length, sha256: hash.digest("hex") };
  } finally { await handle.close(); }
}
