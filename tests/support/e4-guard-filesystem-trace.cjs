// Test-only Node fs boundary observer. It records attempted mutations before executing them.
const fs = require("node:fs");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { syncBuiltinESMExports } = require("node:module");

const trace = process.env.UT_E4_FS_TRACE;
if (!trace) throw new Error("UT_E4_FS_TRACE is required");
const append = fs.appendFileSync.bind(fs);
const sentinelWrite = fs.writeFileSync.bind(fs);
const realpath = fs.realpathSync.native.bind(fs.realpathSync);
append(trace, `${JSON.stringify({ op: "preload", paths: [] })}\n`);

function pathsFor(value) {
  if (typeof value === "number") return [`fd:${value}`];
  if (value instanceof URL) value = fileURLToPath(value);
  if (Buffer.isBuffer(value)) value = value.toString();
  if (typeof value !== "string") return [];
  const absolute = path.resolve(value);
  // Resolve the deepest existing ancestor so symlink/junction destinations are visible.
  let ancestor = absolute;
  const suffix = [];
  for (;;) {
    try {
      const resolved = path.join(realpath(ancestor), ...suffix);
      return resolved === absolute ? [absolute] : [absolute, resolved];
    } catch {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return [absolute];
      suffix.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

let recording = false;
function record(op, values, details = {}) {
  if (recording) return;
  recording = true;
  try {
    const paths = values.flatMap(pathsFor);
    append(trace, `${JSON.stringify({ op, paths, ...details })}\n`);
  } finally {
    recording = false;
  }
}

const watchRoot = process.env.UT_E4_FS_WATCH_ROOT && path.resolve(process.env.UT_E4_FS_WATCH_ROOT);
const collisionRoot = process.env.UT_E4_COLLISION_ROOT && path.resolve(process.env.UT_E4_COLLISION_ROOT);
let collisionInjected = false;
function injectCollision(value) {
  if (recording || !collisionRoot || collisionInjected || typeof value !== "string") return;
  const target = path.resolve(value);
  if (path.dirname(target) !== collisionRoot || path.extname(target) !== ".json") return;
  recording = true;
  try {
    sentinelWrite(target, process.env.UT_E4_COLLISION_SENTINEL || "e4-collision-sentinel", { flag: "wx" });
    collisionInjected = true;
  } finally {
    recording = false;
  }
  record("collision-injected", [target], { mutation: true });
}
function watched(value) {
  return watchRoot && pathsFor(value).some((item) => {
    const relative = path.relative(watchRoot, item);
    return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
  });
}
for (const name of ["readFile", "stat", "lstat", "access", "readdir", "realpath", "readlink", "exists"]) {
  for (const api of [fs, fs.promises]) {
    for (const suffix of api === fs ? ["", "Sync"] : [""]) {
      const key = `${name}${suffix}`;
      const original = api[key];
      if (typeof original !== "function") continue;
      const wrapped = function (...args) {
        if (!recording && watched(args[0])) record(key, [args[0]]);
        return original.apply(this, args);
      };
      if (api === fs && name === "realpath" && typeof original.native === "function") {
        const descriptor = Object.getOwnPropertyDescriptor(original, "native");
        const native = descriptor?.value;
        if (typeof native === "function" && descriptor) {
          Object.defineProperty(wrapped, "native", {
            ...descriptor,
            value: function (...args) {
              if (!recording && watched(args[0])) record(`${key}.native`, [args[0]]);
              return native.apply(original, args);
            },
          });
        }
      }
      api[key] = wrapped;
    }
  }
}

function writable(flags) {
  if (typeof flags === "string") return /[wa+]/.test(flags);
  return typeof flags === "number" && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0;
}

const onePath = ["writeFile", "appendFile", "truncate", "unlink", "rm", "rmdir", "mkdir", "chmod", "chown", "utimes", "symlink", "link", "copyFile", "rename"];
for (const name of onePath) {
  for (const api of [fs, fs.promises]) {
    for (const suffix of api === fs ? ["", "Sync"] : [""]) {
      const key = `${name}${suffix}`;
      const original = api[key];
      if (typeof original !== "function") continue;
      api[key] = function (...args) {
        if (name === "writeFile" || name === "appendFile") injectCollision(args[0]);
        else if (["rename", "link", "copyFile"].includes(name)) injectCollision(args[1]);
        record(
          key,
          ["rename", "link", "symlink", "copyFile"].includes(name) ? args.slice(0, 2) : args.slice(0, 1),
          { mutation: true },
        );
        return original.apply(this, args);
      };
    }
  }
}
for (const api of [fs, fs.promises]) {
  for (const suffix of api === fs ? ["", "Sync"] : [""]) {
    const key = `open${suffix}`;
    const original = api[key];
    api[key] = function (...args) {
      const canWrite = writable(args[1]);
      if (canWrite) injectCollision(args[0]);
      if (canWrite || (!recording && watched(args[0])))
        record(key, [args[0]], { mutation: canWrite });
      return original.apply(this, args);
    };
  }
}
const createWriteStream = fs.createWriteStream;
fs.createWriteStream = function (...args) {
  injectCollision(args[0]);
  record("createWriteStream", [args[0]], { mutation: true });
  return createWriteStream.apply(this, args);
};
syncBuiltinESMExports();
