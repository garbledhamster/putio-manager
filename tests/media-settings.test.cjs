const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createCipheriv, createDecipheriv, randomBytes } = require("node:crypto");
const { SettingsStore } = require("../dist/core/settings");
const { PutioApi } = require("../dist/core/api");

test("keeps provider credentials encrypted and separate from saved rule options", async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "putio-media-settings-")));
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

test("Get key opens only the provider's official setup page", () => {
  const { mediaProviderPage } = require("../dist/media");
  assert.equal(mediaProviderPage("tmdb"), "https://www.themoviedb.org/settings/api");
  assert.equal(mediaProviderPage("openSubtitles"), "https://www.opensubtitles.com/en/consumers");
  for (const input of ["https://example.test/", "__proto__", {}, null]) {
    assert.throws(() => mediaProviderPage(input), /supported media provider/);
  }
});

test("saves provider credentials to an authenticated Remote engine without exposing them", async t => {
  const { ApplicationEngine } = require("../dist/engine/engine");
  const { RemoteEngine, canSendMediaCredentials } = require("../dist/remote/client");
  const { startRemoteServer } = require("../dist/server/server");
  for (const address of ["http://127.0.0.1:8080", "http://[::1]:8080", "https://server.example.test"]) {
    assert.equal(canSendMediaCredentials(address), true);
  }
  for (const address of ["http://192.0.2.1", "http://localhost.example.test", "invalid"]) {
    assert.equal(canSendMediaCredentials(address), false);
  }
  const token = randomBytes(32).toString("base64url");
  const credentials = { available: () => true, encrypt: value => Buffer.from(value), decrypt: value => value.toString() };
  const unsafe = new RemoteEngine({ url: "http://192.0.2.1", token });
  await assert.rejects(unsafe.execute("saveMediaProviders", [{ openSubtitlesKey: "fixture-private-key" }]), /SSH tunnel/);
  await unsafe.close();

  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "putio-remote-media-keys-")));
  const root = path.join(directory, "downloads");
  const stateDirectory = path.join(directory, "state");
  await fs.mkdir(root);
  const options = { stateDirectory, credentials, roots: [{ id: "test", label: "Fixture", path: root }] };
  let engine = await ApplicationEngine.create(options);
  const server = await startRemoteServer(engine, { host: "127.0.0.1", port: 0, clientToken: token });
  const remote = new RemoteEngine({ url: `http://127.0.0.1:${server.address.port}`, token });
  t.after(async () => {
    await remote.close(); await server.close(); await engine?.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const key = "fixture-private-key";
  const endpoint = `http://127.0.0.1:${server.address.port}/v2/commands`;
  const unauthorized = await fetch(endpoint, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ command: "saveMediaProviders", args: [{ openSubtitlesKey: key }] }),
  });
  assert.equal(unauthorized.status, 401);
  assert.equal((await remote.getSnapshot()).mediaProviders.subtitles, false);
  const saved = await remote.execute("saveMediaProviders", [{ openSubtitlesKey: key }]);
  assert.equal(saved.mediaProviders.subtitles, true);
  assert.ok(!JSON.stringify(saved).includes(key));
  await server.close(); await engine.close();
  engine = await ApplicationEngine.create(options);
  const restored = await engine.getSnapshot();
  assert.equal(restored.mediaProviders.subtitles, true);
  assert.ok(!JSON.stringify(restored).includes(key));
});
