const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createCipheriv, createDecipheriv, randomBytes } = require("node:crypto");
const { SettingsStore } = require("../dist/core/settings");
const { PutioApi } = require("../dist/core/api");

test("keeps provider credentials encrypted and separate from saved rule options", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "putio-media-settings-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const key = randomBytes(32);
  const credentials = {
    available: () => true,
    encrypt: text => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const value = Buffer.concat([cipher.update(text), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), value]);
    },
    decrypt: value => {
      const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
      decipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString();
    },
  };
  const first = new SettingsStore(directory, credentials);
  first.mediaProviders = { tmdbToken: "fixture-tmdb-read-token", openSubtitlesKey: "fixture-subtitle-key" };
  first.rules = [{
    id: "rule", folderId: "1", folderName: "Fixture", downloadDirectory: directory,
    extensions: ["mp4"], minSizeBytes: 0, keepFolderStructure: false,
    media: { enabled: true, languages: ["en", "es", "pt-br"] },
  }];
  await first.save();
  const raw = await fs.readFile(path.join(directory, "settings.json"), "utf8");
  assert.doesNotMatch(raw, /fixture-tmdb-read-token|fixture-subtitle-key|tmdbToken|openSubtitlesKey/);
  const second = new SettingsStore(directory, credentials);
  await second.load();
  assert.deepEqual(second.mediaProviders, first.mediaProviders);
  assert.deepEqual(second.rules, first.rules);
});

test("transfers keep only a safe provider file ID for exact download associations", async () => {
  const transfers = [
    { id: 1, file_id: 34, status: "COMPLETED" },
    { id: 2, file_id: "9007199254740999", status: "SEEDING" },
    { id: 3, file_id: 9007199254740999, status: "COMPLETED" },
    { id: 4, file_id: "invalid", status: "COMPLETED" },
    { id: 5, status: "COMPLETED" },
  ];
  const api = new PutioApi(() => "fixture", "https://fixture.example", async () => Response.json({ status: "OK", transfers }));
  const list = await api.listTransfers();
  assert.deepEqual(list.map(row => row.fileId), ["34", "9007199254740999", undefined, undefined, undefined]);
});
