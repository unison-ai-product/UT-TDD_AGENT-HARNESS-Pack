import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export class NodeBootstrapError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "NodeBootstrapError";
    this.code = code;
  }
}

/** repo の中の実在する file だけを、symlink を解決した絶対 path で返す。 */
export function contained(root: string, value: string, code: string): string {
  if (isAbsolute(value)) throw new NodeBootstrapError(code);
  const rootReal = realpathSync(root);
  const candidate = resolve(root, value);
  const lexical = relative(rootReal, candidate);
  if (!lexical || lexical === ".." || lexical.startsWith(`..${sep}`) || isAbsolute(lexical))
    throw new NodeBootstrapError(code);
  const real = realpathSync(candidate);
  const realRelative = relative(rootReal, real);
  if (realRelative === ".." || realRelative.startsWith(`..${sep}`) || isAbsolute(realRelative))
    throw new NodeBootstrapError(code);
  return real;
}
