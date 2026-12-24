import { test } from "node:test";
import assert from "node:assert/strict";
import { followProfile, mornyeQuality } from "../lib/quality.js";

const ORDER = ["flac-hires", "flac-standard", "mp3-320"];
const profile = (enabled, order = ORDER) => ({ order, enabled, cutoff: "flac-standard" });

test("auto without a profile asks for standard FLAC", () => {
  assert.equal(mornyeQuality({ setting: "auto", profile: undefined, upgrade: null }), "LOSSLESS");
});

test("auto prefers hi-res when it ranks above standard", () => {
  assert.equal(followProfile(profile(["flac-hires", "flac-standard"])), "HI_RES_LOSSLESS");
});

test("auto picks standard when hi-res ranks below it", () => {
  const order = ["flac-standard", "flac-hires", "mp3-320"];
  assert.equal(followProfile(profile(["flac-hires", "flac-standard"], order)), "LOSSLESS");
});

test("auto takes whichever FLAC tier is enabled alone", () => {
  assert.equal(followProfile(profile(["flac-hires"])), "HI_RES_LOSSLESS");
  assert.equal(followProfile(profile(["flac-standard"])), "LOSSLESS");
});

test("auto returns null when no FLAC tier is enabled", () => {
  assert.equal(followProfile(profile(["mp3-320", "m4a-256"])), null);
  assert.equal(mornyeQuality({ setting: "auto", profile: profile(["mp3-320"]), upgrade: null }), null);
});

test("a fixed setting ignores the profile", () => {
  assert.equal(mornyeQuality({ setting: "HI_RES_LOSSLESS", profile: profile(["mp3-320"]), upgrade: null }), "HI_RES_LOSSLESS");
  assert.equal(mornyeQuality({ setting: "LOSSLESS", profile: undefined, upgrade: null }), "LOSSLESS");
});

test("an upgrade from hi-res searches nothing", () => {
  assert.equal(mornyeQuality({ setting: "HI_RES_LOSSLESS", upgrade: { currentTier: "flac-hires" } }), null);
  assert.equal(mornyeQuality({ setting: "LOSSLESS", upgrade: { currentTier: "flac-hires" } }), null);
});

test("an upgrade from standard FLAC searches nothing for standard, but does for hi-res", () => {
  assert.equal(mornyeQuality({ setting: "LOSSLESS", upgrade: { currentTier: "flac-standard" } }), null);
  assert.equal(mornyeQuality({ setting: "HI_RES_LOSSLESS", upgrade: { currentTier: "flac-standard" } }), "HI_RES_LOSSLESS");
});

test("an upgrade from a lossy file takes the target tier", () => {
  assert.equal(mornyeQuality({ setting: "LOSSLESS", upgrade: { currentTier: "mp3-320" } }), "LOSSLESS");
  assert.equal(mornyeQuality({ setting: "auto", profile: profile(["flac-standard"]), upgrade: { currentTier: null } }), "LOSSLESS");
});
