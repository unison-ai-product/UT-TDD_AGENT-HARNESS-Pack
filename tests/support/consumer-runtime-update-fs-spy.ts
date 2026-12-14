export const runtimePointerIo = {
  enabled: false,
  failRenameWithEperm: false,
  failPointerModeRestore: false,
  restorePointerMode: 0,
  renameEpermRaised: false,
  failPointerFsync: false,
  pointerRenameCompleted: false,
  failBundleCleanup: false,
  activePointerPath: "",
  settingsPath: "",
  failSettingsRenameWithEperm: false,
  settingsRenameEpermRaised: false,
  priorBundlePath: "",
  renameCalls: [] as Array<{ source: string; destination: string; before: string; after: string }>,
  settingsRenameCalls: [] as Array<{
    source: string;
    destination: string;
    before: string;
    after: string;
    sourceExists: boolean;
  }>,
  cleanupCalls: [] as string[],
  tempWrites: [] as string[],
  directWrites: [] as string[],
  settingsDirectWrites: [] as string[],
  pointerDeletes: [] as string[],
  observations: [] as string[],
};

export function createRuntimeUpdateFsSpy(actual: typeof import("node:fs")) {
  const normalized = (path: unknown) => String(path).replaceAll("\\", "/");
  // A write through a descriptor is attributed to the path it was opened with.
  const openedPaths = new Map<number, string>();
  const observe = () => {
    const path = runtimePointerIo.activePointerPath;
    if (runtimePointerIo.enabled && path)
      runtimePointerIo.observations.push(
        actual.existsSync(path) ? actual.readFileSync(path, "utf8") : "",
      );
  };
  const tracksPointerOrParent = (path: unknown) => {
    const target = normalized(path).replace(/\/$/, "");
    const pointer = normalized(runtimePointerIo.activePointerPath).replace(/\/$/, "");
    return target === pointer || pointer.startsWith(`${target}/`);
  };
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const result = actual.readFileSync(...args);
      if (
        runtimePointerIo.enabled &&
        normalized(args[0]) === normalized(runtimePointerIo.activePointerPath)
      )
        runtimePointerIo.observations.push(result.toString());
      return result;
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      const target =
        typeof args[0] === "number"
          ? (openedPaths.get(args[0]) ?? String(args[0]))
          : normalized(args[0]);
      if (runtimePointerIo.enabled) {
        if (target === normalized(runtimePointerIo.activePointerPath))
          runtimePointerIo.directWrites.push(target);
        if (target === normalized(runtimePointerIo.settingsPath))
          runtimePointerIo.settingsDirectWrites.push(target);
        if (/\/\.active-[^/]+\.tmp$/.test(target)) {
          runtimePointerIo.tempWrites.push(target);
          observe();
        }
      }
      const result = actual.writeFileSync(...args);
      if (
        runtimePointerIo.enabled &&
        (target === normalized(runtimePointerIo.activePointerPath) ||
          /\/\.active-[^/]+\.tmp$/.test(target))
      )
        observe();
      return result;
    },
    truncateSync: (...args: Parameters<typeof actual.truncateSync>) => {
      if (
        runtimePointerIo.enabled &&
        normalized(args[0]) === normalized(runtimePointerIo.activePointerPath)
      )
        runtimePointerIo.directWrites.push(normalized(args[0]));
      if (
        runtimePointerIo.enabled &&
        normalized(args[0]) === normalized(runtimePointerIo.settingsPath)
      )
        runtimePointerIo.settingsDirectWrites.push(normalized(args[0]));
      return actual.truncateSync(...args);
    },
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const flags = args[1];
      const writes =
        typeof flags === "string"
          ? /[wax+]/.test(flags)
          : (Number(flags) &
              (actual.constants.O_WRONLY |
                actual.constants.O_RDWR |
                actual.constants.O_CREAT |
                actual.constants.O_TRUNC |
                actual.constants.O_APPEND)) !==
            0;
      if (
        runtimePointerIo.enabled &&
        writes &&
        normalized(args[0]) === normalized(runtimePointerIo.activePointerPath)
      )
        runtimePointerIo.directWrites.push(normalized(args[0]));
      if (
        runtimePointerIo.enabled &&
        writes &&
        normalized(args[0]) === normalized(runtimePointerIo.settingsPath)
      )
        runtimePointerIo.settingsDirectWrites.push(normalized(args[0]));
      const fd = actual.openSync(...args);
      openedPaths.set(fd, normalized(args[0]));
      return fd;
    },
    appendFileSync: (...args: Parameters<typeof actual.appendFileSync>) => {
      if (
        runtimePointerIo.enabled &&
        normalized(args[0]) === normalized(runtimePointerIo.activePointerPath)
      )
        runtimePointerIo.directWrites.push(normalized(args[0]));
      if (
        runtimePointerIo.enabled &&
        normalized(args[0]) === normalized(runtimePointerIo.settingsPath)
      )
        runtimePointerIo.settingsDirectWrites.push(normalized(args[0]));
      return actual.appendFileSync(...args);
    },
    closeSync: (...args: Parameters<typeof actual.closeSync>) => {
      openedPaths.delete(args[0]);
      return actual.closeSync(...args);
    },
    chmodSync: (...args: Parameters<typeof actual.chmodSync>) => {
      if (
        runtimePointerIo.enabled &&
        runtimePointerIo.failPointerModeRestore &&
        runtimePointerIo.renameEpermRaised &&
        normalized(args[0]) === normalized(runtimePointerIo.activePointerPath) &&
        Number(args[1]) === runtimePointerIo.restorePointerMode
      )
        throw Object.assign(new Error("injected active pointer mode restore failure"), {
          code: "EPERM",
        });
      return actual.chmodSync(...args);
    },
    fsyncSync: (...args: Parameters<typeof actual.fsyncSync>) => {
      if (
        runtimePointerIo.enabled &&
        runtimePointerIo.failPointerFsync &&
        runtimePointerIo.pointerRenameCompleted
      ) {
        runtimePointerIo.failPointerFsync = false;
        throw Object.assign(new Error("injected post-publication fsync failure"), { code: "EIO" });
      }
      return actual.fsyncSync(...args);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      const source = normalized(args[0]);
      const destination = normalized(args[1]);
      if (runtimePointerIo.enabled && destination === normalized(runtimePointerIo.settingsPath)) {
        const sourceExists = actual.existsSync(source);
        const before = actual.existsSync(destination)
          ? actual.readFileSync(destination, "utf8")
          : "";
        if (
          runtimePointerIo.failSettingsRenameWithEperm &&
          !runtimePointerIo.settingsRenameEpermRaised
        ) {
          runtimePointerIo.settingsRenameEpermRaised = true;
          runtimePointerIo.settingsRenameCalls.push({
            source,
            destination,
            before,
            after: before,
            sourceExists,
          });
          throw Object.assign(new Error("injected Claude settings rename EPERM"), {
            code: "EPERM",
          });
        }
        const result = actual.renameSync(...args);
        const after = actual.existsSync(destination)
          ? actual.readFileSync(destination, "utf8")
          : "";
        runtimePointerIo.settingsRenameCalls.push({
          source,
          destination,
          before,
          after,
          sourceExists,
        });
        return result;
      }
      if (runtimePointerIo.enabled && tracksPointerOrParent(args[0])) {
        runtimePointerIo.pointerDeletes.push(source);
        observe();
      }
      if (
        runtimePointerIo.enabled &&
        destination === normalized(runtimePointerIo.activePointerPath)
      ) {
        observe();
        const before = actual.existsSync(destination)
          ? actual.readFileSync(destination, "utf8")
          : "";
        if (runtimePointerIo.failRenameWithEperm) {
          runtimePointerIo.renameEpermRaised = true;
          runtimePointerIo.renameCalls.push({ source, destination, before, after: before });
          throw Object.assign(new Error("injected active pointer EPERM"), { code: "EPERM" });
        }
        const result = actual.renameSync(...args);
        runtimePointerIo.pointerRenameCompleted = true;
        const after = actual.readFileSync(destination, "utf8");
        runtimePointerIo.renameCalls.push({ source, destination, before, after });
        observe();
        return result;
      }
      return actual.renameSync(...args);
    },
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      const target = normalized(args[0]);
      if (runtimePointerIo.enabled && tracksPointerOrParent(args[0])) {
        runtimePointerIo.pointerDeletes.push(target);
        observe();
      }
      if (
        runtimePointerIo.enabled &&
        runtimePointerIo.failBundleCleanup &&
        target.includes("/.ut-tdd/runtime/bundles/") &&
        target !== normalized(runtimePointerIo.priorBundlePath)
      ) {
        runtimePointerIo.cleanupCalls.push(target);
        throw Object.assign(new Error("injected new bundle cleanup EPERM"), { code: "EPERM" });
      }
      const result = actual.rmSync(...args);
      if (runtimePointerIo.enabled && tracksPointerOrParent(args[0])) observe();
      return result;
    },
    unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
      if (runtimePointerIo.enabled && tracksPointerOrParent(args[0])) {
        runtimePointerIo.pointerDeletes.push(normalized(args[0]));
        observe();
      }
      const result = actual.unlinkSync(...args);
      if (runtimePointerIo.enabled && tracksPointerOrParent(args[0])) observe();
      return result;
    },
    rmdirSync: (...args: Parameters<typeof actual.rmdirSync>) => {
      if (runtimePointerIo.enabled && tracksPointerOrParent(args[0])) {
        runtimePointerIo.pointerDeletes.push(normalized(args[0]));
        observe();
      }
      const result = actual.rmdirSync(...args);
      if (runtimePointerIo.enabled && tracksPointerOrParent(args[0])) observe();
      return result;
    },
  };
}
