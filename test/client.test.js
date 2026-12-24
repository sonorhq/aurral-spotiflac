import { test } from "node:test";
import assert from "node:assert/strict";
import { createMornye, MornyeError, readAurralQualityProfile } from "../lib/client.js";
import { stubFetch } from "../fixtures/stub-fetch.js";

const TOKEN = "super-secret-token-value";

test("createMornye sends the token as a cookie and never echoes it in errors", async (t) => {
  const seen = stubFetch(t, () => new Response("Unauthorized", { status: 401 }));
  const client = createMornye({ url: "http://mornye.test/", token: TOKEN });
  await assert.rejects(client.info(), (error) => {
    assert.ok(error instanceof MornyeError);
    assert.equal(error.status, 401);
    assert.equal(error.transient, false);
    assert.ok(!error.message.includes(TOKEN));
    return true;
  });
  assert.equal(seen[0].headers.Cookie, `mornye_web_token=${TOKEN}`);
  assert.equal(seen[0].url, "http://mornye.test/api/v1/info");
});

test("a network failure is transient and says Mornye is unreachable", async (t) => {
  stubFetch(t, () => {
    throw new TypeError("fetch failed");
  });
  const client = createMornye({ url: "http://mornye.test", token: "" });
  await assert.rejects(client.info(), (error) => error.transient === true && /unreachable/.test(error.message));
});

test("a 5xx is transient and carries Mornye's own error text", async (t) => {
  stubFetch(t, () => Response.json({ error: "Disk full" }, { status: 500 }));
  const client = createMornye({ url: "http://mornye.test", token: "" });
  await assert.rejects(client.submit({ url: "x", quality: "LOSSLESS" }), (error) => {
    assert.equal(error.transient, true);
    assert.equal(error.message, "Mornye answered 500: Disk full");
    return true;
  });
});

test("a 404 maps to a clear message without a cookie when no token is set", async (t) => {
  const seen = stubFetch(t, () => Response.json({ error: "No such job." }, { status: 404 }));
  const client = createMornye({ url: "http://mornye.test", token: "" });
  await assert.rejects(client.job("job-1"), (error) => error.status === 404);
  assert.equal(seen[0].headers.Cookie, undefined);
});

test("an unreadable answer is transient", async (t) => {
  stubFetch(t, () => new Response("<html>", { status: 200 }));
  const client = createMornye({ url: "http://mornye.test", token: "" });
  await assert.rejects(client.info(), (error) => error.transient === true);
});

test("a non-http Mornye URL is rejected", () => {
  assert.throws(() => createMornye({ url: "ftp://mornye.test", token: "" }), /http/);
});

test("readAurralQualityProfile sends the key as a header and keeps only the profile", async (t) => {
  const seen = stubFetch(t, () =>
    Response.json({
      apiKey: "must-not-leak",
      qualityProfile: { order: ["flac-hires"], enabled: ["flac-hires"], cutoff: "flac-hires", extra: 1 },
    }),
  );
  const profile = await readAurralQualityProfile({ url: "http://aurral.test/api", key: "k-123" });
  assert.deepEqual(profile, { order: ["flac-hires"], enabled: ["flac-hires"], cutoff: "flac-hires" });
  assert.equal(seen[0].headers["x-api-key"], "k-123");
  assert.equal(seen[0].url, "http://aurral.test/api/settings");
});

test("readAurralQualityProfile fails without a profile and without leaking the key", async (t) => {
  stubFetch(t, () => Response.json({}));
  await assert.rejects(readAurralQualityProfile({ url: "http://aurral.test/api", key: "k-123" }), (error) => {
    assert.equal(error.message, "Aurral settings have no quality profile");
    return true;
  });
});
