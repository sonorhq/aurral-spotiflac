// One JSON file per download, in the plugin's data folder.
import fs from "node:fs/promises";
import path from "node:path";
import { readJson, writeJsonAtomic } from "./files.js";
import { JOB_ID } from "./jobs.js";

const stateFile = (dataFolder, id) => path.join(dataFolder, "jobs", `${id}.json`);

export const readState = (dataFolder, id) => readJson(stateFile(dataFolder, id));
export const saveState = (dataFolder, state) => writeJsonAtomic(stateFile(dataFolder, state.id), state);
export const removeState = (dataFolder, id) => fs.rm(stateFile(dataFolder, id), { force: true });

// Includes ids whose file can't be read, so their folders are never taken for orphans.
export async function listIds(dataFolder) {
  const names = await fs.readdir(path.join(dataFolder, "jobs")).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return names
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -5))
    .filter((id) => JOB_ID.test(id));
}

export async function listStates(dataFolder) {
  const ids = await listIds(dataFolder);
  const states = [];
  // One at a time: a long queue of states could run out of file handles.
  for (const id of ids) {
    const state = await readState(dataFolder, id).catch(() => null);
    if (state) states.push(state);
  }
  return states;
}
