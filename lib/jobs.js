import { randomBytes } from "node:crypto";

// Mornye states that still mean "working". Anything unknown is treated as a
// failure, so an odd answer can't keep a download polling forever.
const WORKING = new Set(["queued", "running", "paused", "retrying"]);
const TERMINAL = new Set(["done", "failed", "cancelled"]);
export const JOB_ID = /^sf-[0-9a-f]{32}$/;
// Time for Mornye to stop writing after a cancel. Past it, the download fails
// rather than hand over files that may still change.
export const CANCEL_GRACE_MS = 2 * 60_000;
// Past this wait, a download refused a slot fails, so Aurral can fall back.
export const MAX_WAIT_MS = 60 * 60_000;

export function newPendingId() {
  return `sf-${randomBytes(16).toString("hex")}`;
}

export function jobTimeoutMs(timeoutSeconds, trackCount) {
  return timeoutSeconds * 1000 * Math.max(1, trackCount);
}

export function jobPhase(job) {
  const status = job?.status;
  if (WORKING.has(status)) return "working";
  if (TERMINAL.has(status)) return status;
  return "failed";
}

export function failureText(job) {
  const itemError = (job?.payload?.items_detail ?? []).map((item) => item?.error).find(Boolean);
  const text = job?.error || itemError || `Mornye ended the job as ${job?.status ?? "unknown"}`;
  return String(text).slice(0, 300);
}

// The job a submit may have created: same exact URL, not already recorded, created
// just after the submit started. The closest one in time wins.
export function pickOwnJob(jobs, state, taken) {
  const gap = (job) => Math.abs(Number(job.created_at) * 1000 - state.submitStartedAt);
  const candidates = jobs.filter(
    (job) =>
      job?.payload?.url === state.url &&
      job.status !== "cancelled" &&
      !taken.has(job.id) &&
      Number(job.created_at) * 1000 >= state.submitStartedAt - 5000,
  );
  return candidates.sort((a, b) => gap(a) - gap(b))[0] ?? null;
}

// Decides what a poll does with a job. Files are handed over only once Mornye
// says the job is over: done, or failed/cancelled with the album's listing
// unchanged across two polls. A single track is handed over only on done.
export function albumOutcome({ kind, phase, audioCount, timedOut, cancelAgeMs, stable }) {
  if (phase === "done") return audioCount > 0 ? "hand-over" : "fail";
  if (phase === "working") {
    if (!timedOut) return "wait";
    if (kind === "track" || audioCount === 0) return "fail";
    if (cancelAgeMs === null) return "cancel";
    return cancelAgeMs < CANCEL_GRACE_MS ? "wait" : "fail";
  }
  if (phase === "failed" || phase === "cancelled") {
    if (kind === "track" || audioCount === 0) return "fail";
    return stable ? "hand-over" : "settle";
  }
  return "fail";
}

// Each download's phase decides its next action. Only "reserve" depends on
// how many other downloads hold a Mornye slot, and the caller counts those.
export function nextStep(state, { now, timeoutMs }) {
  switch (state.phase) {
    case "handed":
      return { action: "answer" };
    case "failed":
      return { action: "error" };
    case "waiting":
      // An overdue download still takes a free slot; it gives up only if refused one.
      return { action: "reserve", overdue: now - state.waitingSince > MAX_WAIT_MS };
    case "submitting":
      return { action: "recover" };
    case "running":
      return { action: "poll", timedOut: now - state.submittedAt > timeoutMs };
    case "moving":
      return { action: "move" };
    default:
      throw new Error("Unknown download state");
  }
}
