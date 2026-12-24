import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { JOB_ID } from "./jobs.js";

const AUDIO_EXTENSIONS = new Set([".flac", ".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".aif", ".aiff"]);
// Mornye writes unfinished audio under these stems, e.g. "a.tmp.m4a".
const UNFINISHED_STEM = /\.(?:tmp|download|temp|part)$/i;

export function pickAudio(listing, { single }) {
  const audio = listing.filter((file) => {
    const name = path.basename(file.path);
    const extension = path.extname(name);
    return (
      !name.startsWith(".") &&
      file.size > 0 &&
      AUDIO_EXTENSIONS.has(extension.toLowerCase()) &&
      !UNFINISHED_STEM.test(path.basename(name, extension))
    );
  });
  if (!single) return audio;
  return audio.sort((a, b) => b.size - a.size).slice(0, 1);
}

export function insideFolder(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function checkDownloadFolder(folder, libraryFolder) {
  if (!path.isAbsolute(folder)) return "Download folder must be an absolute path";
  if (!libraryFolder) return null;
  const download = path.resolve(folder);
  const library = path.resolve(libraryFolder);
  if (download === library || insideFolder(library, download) || insideFolder(download, library)) {
    return "Download folder must not overlap the Aurral library folder";
  }
  return null;
}

// Lists regular files under root without following symlinks, with paths relative to root.
export async function listFiles(root) {
  const files = [];
  const walk = async (relative) => {
    const entries = await fs.readdir(path.join(root, relative), { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const entryPath = path.join(relative, entry.name);
      if (entry.isDirectory()) await walk(entryPath);
      else if (entry.isFile()) {
        // Mornye can rename a finished .part file between the readdir and this call.
        const stats = await fs.lstat(path.join(root, entryPath)).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (stats) files.push({ path: entryPath, size: stats.size });
      }
    }
  };
  await walk("");
  return files;
}

export async function writeJsonAtomic(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(temp, JSON.stringify(data));
  await fs.rename(temp, file);
}

export async function readJson(file) {
  const text = await fs.readFile(file, "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return text === null ? null : JSON.parse(text);
}

// Across filesystems rename fails with EXDEV, so the file is copied and then removed.
export async function moveFile(source, destination, { rename = fs.rename } = {}) {
  try {
    await rename(source, destination);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    const temp = `${destination}.${randomBytes(4).toString("hex")}.part`;
    await fs.copyFile(source, temp);
    await fs.rename(temp, destination);
    await fs.unlink(source);
  }
}

// Only removes sf-<hex> folders directly under downloadFolder. rm unlinks a
// symlink instead of following it, so nothing outside the folder is touched.
export async function removeJobFolder(downloadFolder, folder) {
  const parent = path.dirname(path.resolve(folder));
  if (parent !== path.resolve(downloadFolder) || !JOB_ID.test(path.basename(folder))) return;
  await fs.rm(folder, { recursive: true, force: true });
}

// Only the sf-* child is created: a missing download folder means it isn't mounted.
export async function requireFolder(folder) {
  const stat = await fs.stat(folder).catch(() => null);
  if (!stat?.isDirectory()) {
    throw new Error(`Download folder ${folder} does not exist; mount it into Aurral at the same path`);
  }
}

export async function createJobFolder(folder) {
  await fs.mkdir(folder).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  const stat = await fs.lstat(folder);
  if (!stat.isDirectory()) throw new Error("The job folder is not a directory");
}

export async function exists(file) {
  return fs.lstat(file).then(
    () => true,
    () => false,
  );
}
