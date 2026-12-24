import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the manifest declares Manual Search input, so typed searches reach the plugin", async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(root, "manifest.json"), "utf8"));
  assert.equal(manifest.id, "spotiflac");
  assert.equal(manifest.api, 1);
  assert.deepEqual(manifest.downloadSource.input, { label: "Search text", placeholder: "Artist and title" });
  assert.equal(manifest.downloadSource.tracks, true);
  assert.equal(manifest.downloadSource.albums, true);
});
