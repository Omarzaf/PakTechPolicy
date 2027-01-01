import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const contained = (root, target) => {
  const name = relative(root, target);
  return name === "" || (!isAbsolute(name) && name !== ".." && !name.startsWith(`..${sep}`));
};

// Check every existing component, including the nearest existing ancestor of a
// new output. Symlinks are deliberately refused even when they point in-root.
export async function inspectProjectPath(root, name, { allowMissing = false, kind = "file" } = {}) {
  if (typeof name !== "string" || !name || name.includes("\0")) throw new Error("A project path is required");
  const lexicalRoot = resolve(root);
  const target = resolve(lexicalRoot, name);
  const canonicalRoot = await realpath(lexicalRoot);
  const sourceRoot = contained(lexicalRoot, target) ? lexicalRoot : canonicalRoot;
  if (!contained(sourceRoot, target)) throw new Error("Path must stay inside the project");
  if (!(await lstat(canonicalRoot)).isDirectory()) throw new Error("Project root must be a directory");
  const parts = relative(sourceRoot, target).split(sep).filter(Boolean);
  let current = canonicalRoot;
  for (const [index, part] of parts.entries()) {
    current = resolve(current, part);
    let stat;
    try { stat = await lstat(current); }
    catch (error) {
      if (error.code === "ENOENT" && allowMissing) return resolve(canonicalRoot, ...parts);
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error("Project paths must not contain symlinks");
    const actual = await realpath(current);
    if (!contained(canonicalRoot, actual)) throw new Error("Resolved path leaves the project");
    const isLast = index === parts.length - 1;
    if ((!isLast || kind === "directory") && !stat.isDirectory()) throw new Error("Expected a project directory");
    if (isLast && kind === "file" && !stat.isFile()) throw new Error("Expected a regular project file");
  }
  if (!parts.length && kind === "file") throw new Error("Expected a regular project file");
  return current;
}

export async function readProjectFile(root, name) {
  const target = await inspectProjectPath(root, name);
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Expected a regular project file");
    return await file.readFile("utf8");
  } finally { await file.close(); }
}

export async function mkdirProjectDirectory(root, name) {
  const target = await inspectProjectPath(root, name, { allowMissing: true, kind: "directory" });
  await mkdir(target, { recursive: true });
  return inspectProjectPath(root, target, { kind: "directory" });
}

export async function readProjectDirectory(root, name) {
  return readdir(await inspectProjectPath(root, name, { kind: "directory" }));
}

export async function writeProjectFile(root, name, contents) {
  let target = await inspectProjectPath(root, name, { allowMissing: true });
  await mkdirProjectDirectory(root, dirname(target));
  target = await inspectProjectPath(root, target, { allowMissing: true });
  const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o666);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Expected a regular project file");
    await file.truncate(0);
    await file.writeFile(contents, "utf8");
  } finally { await file.close(); }
}
