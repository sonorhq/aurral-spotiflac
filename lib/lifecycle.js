// The life of a download: waiting, submitting, running, moving, then handed or failed.
// A state file has one writer at a time: the holder of that download's lock, or
// the move it started. While a move runs, locked calls only read.
import fs from "node:fs/promises";
import path from "node:path";
import { createMornye, MornyeError } from "./client.js";
import { config } from "./config.js";
import {
  createJobFolder,
  exists,
  insideFolder,
  listFiles,
  pickAudio,
  removeJobFolder,
  requireFolder,
} from "./files.js";
import { albumOutcome, failureText, JOB_ID, jobPhase, nextStep, pickOwnJob } from "./jobs.js";
import { listIds, listStates, readState, removeState, saveState } from "./store.js";

const HOUR_MS = 60 * 60_000;
// Aurral polls a download for up to 24 h, so only well past that is one abandoned.
const EXPIRE_MS = 48 * HOUR_MS;
// Only downloads polled this recently hold a Mornye slot.
const ACTIVE_WINDOW_MS = 2 * 60_000;
const MAX_UNREAD_POLLS = 8;
const MAX_SUBMIT_ATTEMPTS = 3;
// How long a call waits for background work before leaving it running.
const MOVE_WAIT_MS = 2_000;
const SWEEP_WAIT_MS = 2_000;
const DISCARD_WAIT_MS = 10_000;
const UNKNOWN = "This download is no longer known to the plugin";

export function createLifecycle(hooks) {
  const locks = new Map();
  const moves = new Map();
  // Spotify URLs with a submit awaiting its answer, so recovery can't claim that job.
  const inFlight = new Map();
  let claims = Promise.resolve();

  // Slot reservations and job claims must see every other download's state at once.
  // Nothing inside may touch the network.
  function exclusively(task) {
    const run = claims.then(task);
    claims = run.catch(() => {});
    return run;
  }

  function withLock(id, task) {
    const run = (locks.get(id) ?? Promise.resolve()).then(task);
    const tail = run.catch(() => {});
    locks.set(id, tail);
    tail.then(() => {
      if (locks.get(id) === tail) locks.delete(id);
    });
    return run;
  }

  const busy = (id) => locks.has(id) || moves.has(id);

  async function status(input) {
    const { id } = input;
    if (!JOB_ID.test(String(id))) throw new Error("Unknown download");
    return withLock(id, () => advance(input));
  }

  async function advance(input) {
    const { id, dataFolder } = input;
    if (moves.has(id)) return reportMove(dataFolder, id);
    const state = await readState(dataFolder, id);
    if (!state) throw new Error(UNKNOWN);
    const now = Date.now();
    const cfg = config(input);
    const ctx = { input, cfg, client: createMornye(cfg), state, now };
    // Saved before anything else, so no other call can take this download for abandoned.
    state.lastPolledAt = now;
    // A failed write must not cost a finished download its answer.
    await save(ctx).catch(() => {});
    await waitUpTo(sweep(dataFolder, cfg, now), SWEEP_WAIT_MS);
    const step = nextStep(state, { now, timeoutMs: state.timeoutMs });
    switch (step.action) {
      case "answer":
        return state.answer;
      case "error":
        throw new Error(state.error);
      case "reserve":
        return reserve(ctx, step.overdue);
      case "recover":
        return recover(ctx);
      case "poll":
        return poll(ctx, step.timedOut);
      case "move":
        startMove(dataFolder, id);
        return reportMove(dataFolder, id);
    }
  }

  async function reserve(ctx, overdue) {
    const { state, cfg, input, now } = ctx;
    const reserved = await exclusively(async () => {
      if ((await countActive(input.dataFolder, state.id, now)) >= cfg.maxConcurrent) return false;
      state.phase = "submitting";
      state.submitStartedAt = now;
      await save(ctx);
      return true;
    });
    if (reserved) return submit(ctx);
    if (overdue) return fail(ctx, "Waited an hour for a free Mornye slot");
    return { done: false };
  }

  async function countActive(dataFolder, exceptId, now) {
    const states = await listStates(dataFolder);
    return states.filter(
      (other) =>
        other.id !== exceptId &&
        (other.phase === "submitting" || other.phase === "running") &&
        now - other.lastPolledAt < ACTIVE_WINDOW_MS,
    ).length;
  }

  async function submit(ctx) {
    const { state, client } = ctx;
    try {
      await requireFolder(state.downloadFolder);
      await createJobFolder(state.jobFolder);
    } catch (error) {
      return fail(ctx, error.message);
    }
    inFlight.set(state.url, (inFlight.get(state.url) ?? 0) + 1);
    try {
      let job;
      try {
        job = await client.submit({
          url: state.url,
          quality: state.quality,
          services: state.services.length ? state.services : undefined,
          outputDir: state.jobFolder,
        });
      } catch (error) {
        return await afterError(ctx, error);
      }
      if (typeof job?.id !== "string" || !job.id) return await fail(ctx, "Mornye answered without a job id");
      await running(ctx, job.id);
      return { done: false };
    } finally {
      const left = inFlight.get(state.url) - 1;
      if (left) inFlight.set(state.url, left);
      else inFlight.delete(state.url);
    }
  }

  async function running(ctx, mornyeId) {
    Object.assign(ctx.state, { mornyeId, phase: "running", submittedAt: Date.now(), unreadPolls: 0 });
    await save(ctx);
  }

  // The job id is only saved after Mornye answers, so a crash in between leaves
  // "submitting". Mornye's job list then shows whether the submit landed.
  async function recover(ctx) {
    const { state } = ctx;
    let claimed;
    try {
      claimed = await claimJob(ctx.input.dataFolder, state, ctx.client);
    } catch (error) {
      return afterError(ctx, error);
    }
    if (claimed !== false) return { done: false };
    state.submitAttempts += 1;
    if (state.submitAttempts >= MAX_SUBMIT_ATTEMPTS) return fail(ctx, "Mornye did not accept the download");
    state.phase = "waiting";
    state.unreadPolls = 0;
    await save(ctx);
    return { done: false };
  }

  // Finds the Mornye job a submit left behind and records it in the same step, so
  // two downloads of one track can't both take it. Null means it can't tell yet.
  async function claimJob(dataFolder, state, client) {
    const jobs = await client.jobs();
    return exclusively(async () => {
      if (inFlight.has(state.url)) return null;
      const others = (await listStates(dataFolder)).filter((other) => other.id !== state.id);
      const taken = new Set(others.map((other) => other.mornyeId).filter(Boolean));
      const job = pickOwnJob(jobs, state, taken);
      if (!job) return false;
      await running({ input: { dataFolder }, state }, job.id);
      return true;
    });
  }

  async function poll(ctx, timedOut) {
    const { state, now, client } = ctx;
    let job = null;
    let phase;
    try {
      job = await client.job(state.mornyeId);
      phase = jobPhase(job);
    } catch (error) {
      if (error instanceof MornyeError && error.status === 404) phase = "missing";
      else return afterError(ctx, error);
    }
    state.unreadPolls = 0;
    const cancelAgeMs = state.cancelRequestedAt ? now - state.cancelRequestedAt : null;
    const listing = phase === "working" && !timedOut ? [] : await listFiles(state.jobFolder);
    const audio = pickAudio(listing, { single: state.kind === "track" });
    const snapshot = audio.map((file) => `${file.path}:${file.size}`).sort().join("\n");
    const outcome = albumOutcome({
      kind: state.kind,
      phase,
      audioCount: audio.length,
      timedOut,
      cancelAgeMs,
      stable: state.settled === snapshot,
    });
    if (outcome === "fail") return fail(ctx, failureMessage(state, phase, job));
    if (outcome === "hand-over") {
      state.files = audio.map((file) => file.path);
      state.directory = ctx.input.directory;
      state.phase = "moving";
      await save(ctx);
      startMove(ctx.input.dataFolder, state.id);
      return reportMove(ctx.input.dataFolder, state.id);
    }
    if (outcome === "settle") state.settled = snapshot;
    if (outcome === "cancel") {
      state.cancelRequestedAt = now;
      await cancelQuietly(client, state.mornyeId);
    }
    await save(ctx);
    return { done: false };
  }

  // The move runs in the background, so a slow copy can't hold up a call. It is
  // reported here if it ends quickly, or by a later status.
  async function reportMove(dataFolder, id) {
    await waitUpTo(moves.get(id)?.done, MOVE_WAIT_MS);
    const state = await readState(dataFolder, id);
    if (!state) throw new Error(UNKNOWN);
    if (state.phase === "handed") return state.answer;
    if (state.phase === "failed") throw new Error(state.error);
    return { done: false };
  }

  // Files move one by one, and the list is saved first, so a restart resumes here.
  function startMove(dataFolder, id) {
    const move = { stopped: false };
    moves.set(id, move);
    move.done = (async () => {
      const state = await readState(dataFolder, id);
      try {
        await moveFiles(state, move);
        state.answer = state.kind === "track" ? { done: true, path: state.files[0] } : { done: true };
        state.phase = "handed";
      } catch (error) {
        if (move.stopped) return;
        await removeFolder(state);
        state.phase = "failed";
        state.error = `Could not move the finished files: ${error.message}`;
      }
      if (!move.stopped) await saveState(dataFolder, state);
    })()
      // An unsaved outcome leaves "moving", and the next status resumes it.
      .catch(() => {})
      .finally(() => moves.delete(id));
  }

  async function moveFiles(state, move) {
    for (const relative of state.files) {
      if (move.stopped) return;
      const source = path.join(state.jobFolder, relative);
      const destination = path.join(state.directory, relative);
      if (!insideFolder(state.directory, destination)) throw new Error("A file would leave the Aurral folder");
      if (await exists(source)) {
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await hooks.moveFile(source, destination);
      } else if (!(await exists(destination))) {
        throw new Error("A finished file is missing from the download folder");
      }
    }
    await removeFolder(state);
  }

  // Transient failures (network, 5xx, bad answers) count as unread checks and keep
  // the download waiting. Anything else fails it now.
  async function afterError(ctx, error) {
    if (!(error instanceof MornyeError && error.transient)) return fail(ctx, error.message);
    const { state } = ctx;
    state.unreadPolls += 1;
    if (state.unreadPolls >= MAX_UNREAD_POLLS) {
      return fail(ctx, `Mornye stayed unreachable for ${state.unreadPolls} checks`);
    }
    await save(ctx);
    return { done: false };
  }

  async function fail(ctx, message) {
    const { state } = ctx;
    if (state.mornyeId) await cancelQuietly(ctx.client, state.mornyeId);
    await removeFolder(state);
    state.phase = "failed";
    state.error = message;
    await save(ctx);
    throw new Error(message);
  }

  async function discard(input) {
    const { id, dataFolder } = input;
    try {
      if (!JOB_ID.test(String(id))) return;
      await withLock(id, async () => {
        const move = moves.get(id);
        if (move) {
          move.stopped = true;
          await waitUpTo(move.done, DISCARD_WAIT_MS);
        }
        const state = await readState(dataFolder, id);
        if (state) await remove(dataFolder, createMornye(config(input)), state);
      });
    } catch {
      // Discard never throws; anything it leaves behind expires later.
    }
  }

  // Cancels whatever Mornye still runs for a download, then forgets it.
  async function remove(dataFolder, client, state) {
    // A submit that never saved its id may still have created a job.
    if (state.phase === "submitting") {
      await claimJob(dataFolder, state, client).catch(() => {});
    }
    if (state.phase === "running") await cancelQuietly(client, state.mornyeId);
    await removeFolder(state);
    await removeState(dataFolder, state.id);
  }

  // Expires abandoned downloads and removes job folders that have no state.
  async function sweep(dataFolder, cfg, now) {
    const abandoned = (state) => now - state.lastPolledAt > EXPIRE_MS;
    const stale = (await listStates(dataFolder)).filter(abandoned);
    await Promise.all(
      stale.map(({ id }) => {
        // Never queue behind a busy download: two calls doing so would deadlock.
        if (busy(id)) return null;
        return withLock(id, async () => {
          const state = await readState(dataFolder, id);
          if (state && abandoned(state)) await remove(dataFolder, createMornye(cfg), state);
        });
      }),
    );
    await sweepOrphans(cfg.downloadFolder, new Set(await listIds(dataFolder)), now);
  }

  return { status, discard };
}

function save(ctx) {
  return saveState(ctx.input.dataFolder, ctx.state);
}

async function removeFolder(state) {
  await removeJobFolder(state.downloadFolder, state.jobFolder).catch(() => {});
}

function failureMessage(state, phase, job) {
  if (phase === "done") return "Mornye finished without an audio file";
  if (phase === "missing") return "Mornye no longer has this download";
  if (phase === "working" && state.cancelRequestedAt) {
    return "Mornye did not confirm the cancel of a timed-out download";
  }
  if (phase === "working") return `Mornye did not finish within ${Math.round(state.timeoutMs / 60_000)} minutes`;
  return failureText(job);
}

async function sweepOrphans(downloadFolder, known, now) {
  const names = await fs.readdir(downloadFolder).catch(() => []);
  for (const name of names) {
    if (!JOB_ID.test(name) || known.has(name)) continue;
    const folder = path.join(downloadFolder, name);
    const stat = await fs.lstat(folder).catch(() => null);
    if (stat?.isDirectory() && now - stat.mtimeMs > EXPIRE_MS) {
      await removeJobFolder(downloadFolder, folder).catch(() => {});
    }
  }
}

async function cancelQuietly(client, id) {
  await client.cancel(id).catch(() => {});
}

// Waits for the promise to settle, at most ms; it keeps running either way.
async function waitUpTo(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([Promise.resolve(promise).catch(() => {}), timeout]);
  clearTimeout(timer);
}
