import { test } from "node:test";
import assert from "node:assert/strict";
import { albumOutcome, CANCEL_GRACE_MS, failureText, jobPhase, jobTimeoutMs, newPendingId, nextStep, pickOwnJob } from "../lib/jobs.js";

const MAX_WAIT_MS = 60 * 60_000;

test("jobPhase maps Mornye statuses", () => {
  for (const status of ["queued", "running", "paused", "retrying"]) assert.equal(jobPhase({ status }), "working");
  assert.equal(jobPhase({ status: "done" }), "done");
  assert.equal(jobPhase({ status: "failed" }), "failed");
  assert.equal(jobPhase({ status: "cancelled" }), "cancelled");
});

test("jobPhase treats an unknown or missing status as a failure", () => {
  assert.equal(jobPhase({ status: "mystery" }), "failed");
  assert.equal(jobPhase(null), "failed");
});

test("failureText prefers the job error, then the first item error, then the status", () => {
  assert.equal(failureText({ error: "Region locked" }), "Region locked");
  assert.equal(failureText({ payload: { items_detail: [{ error: null }, { error: "Gateway 428" }] } }), "Gateway 428");
  assert.equal(failureText({ status: "cancelled" }), "Mornye ended the job as cancelled");
  assert.equal(failureText({ error: "x".repeat(500) }).length, 300);
});

const outcome = (overrides) => albumOutcome({ kind: "album", phase: "done", audioCount: 1, timedOut: false, cancelAgeMs: null, stable: false, ...overrides });

test("a single track is handed over only when Mornye says done", () => {
  assert.equal(outcome({ kind: "track", phase: "done", audioCount: 1 }), "hand-over");
  assert.equal(outcome({ kind: "track", phase: "done", audioCount: 0 }), "fail");
  assert.equal(outcome({ kind: "track", phase: "failed", audioCount: 1 }), "fail");
  assert.equal(outcome({ kind: "track", phase: "cancelled", audioCount: 1 }), "fail");
  assert.equal(outcome({ kind: "track", phase: "missing", audioCount: 1 }), "fail");
});

test("a finished album is handed over on done, and fails with no audio", () => {
  assert.equal(outcome({ phase: "done", audioCount: 3 }), "hand-over");
  assert.equal(outcome({ phase: "done", audioCount: 0 }), "fail");
});

test("a failed or cancelled album waits for two identical listings before handing over", () => {
  assert.equal(outcome({ phase: "failed", audioCount: 4, stable: false }), "settle");
  assert.equal(outcome({ phase: "failed", audioCount: 4, stable: true }), "hand-over");
  assert.equal(outcome({ phase: "cancelled", audioCount: 1, stable: false }), "settle");
  assert.equal(outcome({ phase: "failed", audioCount: 0, stable: true }), "fail");
});

test("a 404 is not a confirmed end, so it fails", () => {
  assert.equal(outcome({ phase: "missing", audioCount: 3 }), "fail");
});

test("a job inside its timeout keeps waiting", () => {
  assert.equal(outcome({ phase: "working", audioCount: 0, timedOut: false }), "wait");
  assert.equal(outcome({ phase: "working", audioCount: 2, timedOut: false }), "wait");
});

test("a timed-out album with nothing on disk fails", () => {
  assert.equal(outcome({ phase: "working", audioCount: 0, timedOut: true }), "fail");
});

test("a timed-out album with files cancels, waits for the cancel, and fails if it is never confirmed", () => {
  assert.equal(outcome({ phase: "working", audioCount: 2, timedOut: true, cancelAgeMs: null }), "cancel");
  assert.equal(outcome({ phase: "working", audioCount: 2, timedOut: true, cancelAgeMs: 1000 }), "wait");
  assert.equal(outcome({ phase: "working", audioCount: 2, timedOut: true, cancelAgeMs: CANCEL_GRACE_MS - 1 }), "wait");
  assert.equal(outcome({ phase: "working", audioCount: 2, timedOut: true, cancelAgeMs: CANCEL_GRACE_MS }), "fail");
});

test("a timed-out track fails rather than waiting for a cancel", () => {
  assert.equal(outcome({ kind: "track", phase: "working", audioCount: 1, timedOut: true, cancelAgeMs: null }), "fail");
});

test("nextStep reserves a slot for a waiting download, marking it overdue after an hour", () => {
  const state = { phase: "waiting", waitingSince: 0 };
  assert.deepEqual(nextStep(state, { now: 1, timeoutMs: 1 }), { action: "reserve", overdue: false });
  assert.deepEqual(nextStep(state, { now: MAX_WAIT_MS + 1, timeoutMs: 1 }), { action: "reserve", overdue: true });
});

test("nextStep starts the timeout clock at submission", () => {
  const state = { phase: "running", submittedAt: 1000 };
  assert.deepEqual(nextStep(state, { now: 1500, timeoutMs: 1000 }), { action: "poll", timedOut: false });
  assert.deepEqual(nextStep(state, { now: 2001, timeoutMs: 1000 }), { action: "poll", timedOut: true });
});

test("nextStep resumes interrupted phases and rejects unknown ones", () => {
  const options = { now: 0, timeoutMs: 1 };
  assert.equal(nextStep({ phase: "submitting" }, options).action, "recover");
  assert.equal(nextStep({ phase: "moving" }, options).action, "move");
  assert.equal(nextStep({ phase: "handed" }, options).action, "answer");
  assert.equal(nextStep({ phase: "failed" }, options).action, "error");
  assert.throws(() => nextStep({ phase: "nope" }, options), /Unknown download state/);
});

test("jobTimeoutMs scales an album by its track count", () => {
  assert.equal(jobTimeoutMs(600, 1), 600_000);
  assert.equal(jobTimeoutMs(600, 12), 7_200_000);
  assert.equal(jobTimeoutMs(600, 0), 600_000);
});

test("newPendingId returns sf- plus 32 hex characters, unique each time", () => {
  const first = newPendingId();
  assert.match(first, /^sf-[0-9a-f]{32}$/);
  assert.notEqual(first, newPendingId());
});

test("pickOwnJob takes the closest untaken, uncancelled job with the same URL", () => {
  const state = { url: "u", submitStartedAt: 100_000 };
  const job = (id, createdAt, extra = {}) => ({ id, created_at: createdAt, status: "running", payload: { url: "u" }, ...extra });
  const jobs = [
    job("old", 90),
    job("other", 100, { payload: { url: "v" } }),
    job("cancelled", 100, { status: "cancelled" }),
    job("taken", 100),
    job("later", 103),
    job("close", 101),
  ];
  assert.equal(pickOwnJob(jobs, state, new Set(["taken"])).id, "close");
  assert.equal(pickOwnJob([], state, new Set()), null);
});
