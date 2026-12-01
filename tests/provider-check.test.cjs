const test = require("node:test");
const assert = require("node:assert/strict");
const { checkMediaProvider } = require("../dist/core/provider-check");

for (const provider of ["tmdb", "openSubtitles"]) {
  test(`checks ${provider} authentication with a read-only request and redacted results`, async () => {
    const credentials = { tmdbToken: "generated-tmdb", openSubtitlesKey: "generated-subtitle" };
    const signal = new AbortController().signal;
    const missing = await checkMediaProvider(provider, {}, () => { throw Error("Unexpected request"); }, signal);
    assert.equal(missing.verified, false);
    let count = 0;
    const transport = async (url, init) => {
      count++;
      assert.equal(init.redirect, "error");
      assert.ok(!JSON.stringify(url).includes("generated-"));
      assert.equal(init.method ?? "GET", "GET");
      const headers = new Headers(init.headers);
      assert.equal(provider === "tmdb" ? headers.get("Authorization") : headers.get("Api-Key"),
        provider === "tmdb" ? "Bearer generated-tmdb" : "generated-subtitle");
      return Response.json(provider === "tmdb" ? { success: true } : { data: [], total_count: 0 });
    };
    assert.deepEqual(await checkMediaProvider(provider, credentials, transport, signal), { verified: true, message: "Connection verified." });
    assert.equal(count, 1);
    for (const bad of [() => Response.json({ secret: "generated-sensitive" }), () => new Response("generated-sensitive", { status: 401 }), () => { throw Error("generated-sensitive"); }]) {
      const result = await checkMediaProvider(provider, credentials, bad, signal);
      assert.equal(result.verified, false);
      assert.doesNotMatch(JSON.stringify(result), /generated-/);
    }
  });
}
