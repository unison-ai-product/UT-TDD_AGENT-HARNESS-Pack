import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

// #661: 再帰削除が node_modules の junction / symlink を辿り、リンク先 (primary の
// node_modules) を全消去する事故の再発防止。再帰削除の前に、対象と直下の子にある
// リンクだけをリンク自体として外す。外せない場合は削除に進まず例外を投げる (fail-closed)。

export interface LinkOps {
  lstatIsLink(path: string): boolean | undefined;
  unlinkLink(path: string): void;
  listChildren(path: string): string[];
}

const nodeLinkOps: LinkOps = {
  lstatIsLink(path) {
    try {
      return lstatSync(path).isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  },
  unlinkLink(path) {
    try {
      rmdirSync(path);
    } catch {
      unlinkSync(path);
    }
  },
  listChildren(path) {
    return readdirSync(path);
  },
};

function detachLink(path: string, ops: LinkOps): void {
  try {
    ops.unlinkLink(path);
  } catch (error) {
    throw new Error(`safe_remove_unlink_failed:${path}:${(error as Error).message}`);
  }
  if (ops.lstatIsLink(path) !== undefined) throw new Error(`safe_remove_link_remains:${path}`);
}

/** target と直下の子のリンクをリンク自体として外す。リンク先の中身には触れない。 */
export function detachLinksBeforeRemove(target: string, ops: LinkOps = nodeLinkOps): void {
  const self = ops.lstatIsLink(target);
  if (self === undefined) return;
  if (self) {
    detachLink(target, ops);
    return;
  }
  let children: string[];
  try {
    children = ops.listChildren(target);
  } catch (error) {
    // ディレクトリでなければ子は無い。それ以外の列挙失敗はリンクを検査できないので拒否する。
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return;
    throw new Error(`safe_remove_inspect_failed:${target}:${(error as Error).message}`);
  }
  for (const name of children) {
    const child = join(target, name);
    if (ops.lstatIsLink(child) === true) detachLink(child, ops);
  }
}
