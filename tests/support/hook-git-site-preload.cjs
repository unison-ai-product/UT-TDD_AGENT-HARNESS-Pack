// Loaded by Node before the hook, including Node workers that inherit NODE_OPTIONS.
const childProcess = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");
const { basename, isAbsolute, relative } = require("node:path");
const { getCallSites } = require("node:util");
const { fileURLToPath } = require("node:url");

function callingSite() {
  const root = process.env.HGIT_SOURCE_ROOT;
  if (!root) return null;
  for (const { scriptName, lineNumber, functionName } of getCallSites(30, { sourceMap: true })) {
    const path = scriptName.startsWith("file:") ? fileURLToPath(scriptName) : scriptName;
    if (!isAbsolute(path) || path === __filename) continue;
    const local = relative(root, path).replaceAll("\\", "/");
    // The Windows adapter forwards the original invocation after adding windowsHide.
    if (local === "src/runtime/windows-hide.ts" && functionName === "wrapped") continue;
    if (local && !local.startsWith("../") && !isAbsolute(local)) {
      return { path: local, line: lineNumber };
    }
  }
  return null;
}

// The shim receives this value from the same OS launch that it records.
// No ordering or argv-based correlation is needed across concurrent workers.
for (const name of ["execFileSync", "execFile", "spawnSync", "spawn", "exec", "execSync"]) {
  const original = childProcess[name];
  childProcess[name] = function withGitSite(...args) {
    const shellCommand = name === "exec" || name === "execSync";
    if (!shellCommand && (typeof args[0] !== "string" || !/^git(?:\.exe)?$/i.test(basename(args[0])))) {
      return Reflect.apply(original, this, args);
    }
    const index = !shellCommand && Array.isArray(args[1]) ? 2 : 1;
    if (typeof args[index] === "function") args.splice(index, 0, undefined);
    const options = typeof args[index] === "string" ? { encoding: args[index] } : args[index] ?? {};
    args[index] = {
      ...options,
      env: { ...(options.env ?? process.env), HGIT_CALL_SITE: JSON.stringify(callingSite()) },
    };
    return Reflect.apply(original, this, args);
  };
}
syncBuiltinESMExports();
