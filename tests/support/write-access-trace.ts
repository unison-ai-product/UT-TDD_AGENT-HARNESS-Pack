import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function writeAccessTrace(
  root: string,
  watchedPaths: readonly string[],
): {
  readonly nodeOptions: string;
  readonly logPath: string;
} {
  const logPath = join(root, "denied-path-access.jsonl");
  const tracePath = join(root, "access-trace.mjs");
  const source = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const watched = ${JSON.stringify(watchedPaths.map((path) => resolve(path).replaceAll("\\", "/").toLowerCase()))};
const log = ${JSON.stringify(logPath)};
const pathText = (value) => typeof value === "string" ? value.replaceAll("\\\\", "/").toLowerCase() : String(value);
for (const name of ["access", "accessSync", "existsSync", "open", "openSync", "readFile", "readFileSync", "stat", "statSync", "lstat", "lstatSync", "realpath", "realpathSync", "createReadStream"]) {
  const original = fs[name];
  if (typeof original !== "function") continue;
  const wrapped = function(path, ...args) {
    const candidate = pathText(path);
    if (watched.some((value) => candidate === value || candidate.startsWith(value + "/"))) fs.appendFileSync(log, JSON.stringify({ api: name, path: candidate }) + "\\n");
    return original.call(this, path, ...args);
  };
  if (typeof original.native === "function") wrapped.native = function(path, ...args) {
    const candidate = pathText(path);
    if (watched.some((value) => candidate === value || candidate.startsWith(value + "/"))) fs.appendFileSync(log, JSON.stringify({ api: name + ".native", path: candidate }) + "\\n");
    return original.native.call(original, path, ...args);
  };
  fs[name] = wrapped;
}
syncBuiltinESMExports();
for (const name of ["access", "open", "readFile", "stat", "lstat", "realpath"]) {
  const original = fs.promises[name];
  if (typeof original !== "function") continue;
  fs.promises[name] = async function(path, ...args) {
    const candidate = pathText(path);
    if (watched.some((value) => candidate === value || candidate.startsWith(value + "/"))) fs.appendFileSync(log, JSON.stringify({ api: "promises." + name, path: candidate }) + "\\n");
    return original.call(this, path, ...args);
  };
}
`;
  writeFileSync(tracePath, source, "utf8");
  return { nodeOptions: `--import=${pathToFileURL(tracePath).href}`, logPath };
}
