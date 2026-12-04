/** issue #2074 / L6 §4: 他者の編集を上書きしない書き込み手順 (退避 + 排他配置)。 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const rand = (): string => randomBytes(4).toString("hex");

export interface WriteHooks {
  beforeWrite?: () => void;
  afterRename?: () => void;
  beforeRestore?: () => void;
  afterLink?: () => void;
  tmpName?: () => string;
  afterTmpOpen?: () => void;
  writeChunk?: (fd: number, bytes: Buffer, offset: number) => number;
  closeTmp?: (fd: number) => void;
}

type WriteOutcome = "fixed" | "skippedChanged" | "conflict" | "failed";

/** 上書きしない配置。hard link が使えない file system では、排他的な copy に落とす。 */
function placeNoClobber(src: string, dest: string): void {
  try {
    linkSync(src, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    copyFileSync(src, dest, constants.COPYFILE_EXCL);
  }
}

/** 退避名を排他的に予約する (空 file を `wx` で作る。衝突したら乱数を替えて再試行する)。 */
function reserveBackup(abs: string, hash12: string): string | null {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `${abs}.autofix-orig.${hash12}.${rand()}`;
    try {
      closeSync(openSync(candidate, "wx"));
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
    }
  }
  return null;
}

/** 一時 file を排他作成する。作成できた file だけを所有し、書込みに失敗したらそれを消す。 */
function createTmp(abs: string, body: string, hooks: WriteHooks): string {
  for (let attempt = 0; ; attempt++) {
    const name = hooks.tmpName?.() ?? `${abs}.autofix-tmp.${rand()}`;
    let fd: number;
    try {
      fd = openSync(name, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 8) throw error;
      continue;
    }
    const bytes = Buffer.from(body, "utf8");
    try {
      hooks.afterTmpOpen?.();
      // 短い書込みでも全バイトを書き終えるまで続ける。
      for (let done = 0; done < bytes.length; )
        done += hooks.writeChunk?.(fd, bytes, done) ?? writeSync(fd, bytes, done);
      (hooks.closeTmp ?? closeSync)(fd);
    } catch (error) {
      try {
        (hooks.closeTmp ?? closeSync)(fd);
      } catch {
        // close の失敗に依らず、所有する tmp の後始末へ進む。
      }
      rmSync(name, { force: true });
      throw error;
    }
    return name;
  }
}

/**
 * §4 の 5。他者の編集を上書きしない書き込み。成功時は退避を残して `backup` に載せる (次の write 実行で後始末)。
 * conflict で退避を残したときだけ `backup` を返す。原本は、必ず対象 path か退避のどちらかに残る。
 */
export function writeWithBackup(
  target: { abs: string; evalHash: string; eol: "lf" | "crlf" },
  text: string,
  hooks: WriteHooks = {},
): { outcome: WriteOutcome; backup?: string } {
  const { abs, evalHash, eol } = target;
  const current = existsSync(abs) ? sha256(readFileSync(abs)) : "";
  if (current !== evalHash) return { outcome: "skippedChanged" };
  let tmp = "";
  const backup = reserveBackup(abs, evalHash.slice(0, 12));
  if (backup === null) return { outcome: "failed" };
  try {
    hooks.beforeWrite?.();
    tmp = createTmp(abs, eol === "crlf" ? text.replaceAll("\n", "\r\n") : text, hooks);
    renameSync(abs, backup);
    hooks.afterRename?.();
  } catch {
    if (tmp !== "") rmSync(tmp, { force: true });
    if (existsSync(abs) || !existsSync(backup)) rmSync(backup, { force: true });
    else renameSync(backup, abs);
    return { outcome: "failed" };
  }
  try {
    if (sha256(readFileSync(backup)) !== evalHash) {
      rmSync(tmp, { force: true });
      hooks.beforeRestore?.();
      try {
        placeNoClobber(backup, abs);
        unlinkSync(backup);
        return { outcome: "conflict" };
      } catch {
        return { outcome: "conflict", backup };
      }
    }
    placeNoClobber(tmp, abs);
    hooks.afterLink?.();
    unlinkSync(tmp);
    return { outcome: "fixed", backup };
  } catch {
    rmSync(tmp, { force: true });
    if (!existsSync(abs)) {
      try {
        placeNoClobber(backup, abs);
        unlinkSync(backup);
        return { outcome: "failed" };
      } catch {
        return { outcome: "conflict", backup };
      }
    }
    return { outcome: "conflict", backup };
  }
}
