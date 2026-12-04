/**
 * GitHub Actions の `if` 式の、この oracle に必要な部分集合の評価器。
 * 対応: `${{ }}` の外側、`&&` `||` `!` `==` `!=` `()`、文字列 literal、`needs.<job>.result`、
 * `github.event_name`、状態関数 `always()` `success()` `failure()` `cancelled()`。
 * 状態関数を含まない式には、暗黙の `success()` (すべての needs が success) を足す。
 */
export interface ExprContext {
  event: string;
  /** needs の job ごとの結果。完了前は "pending"。 */
  needs: Record<string, string>;
  /** 式を評価する job / step が依存する job (success() / failure() の対象)。 */
  scope: string[];
  /** step の評価では、同じ job の前の step が全部成功しているか (success() / failure() の対象)。 */
  stepOk?: boolean;
}

const STATUS_FUNCTIONS = /\b(always|success|failure|cancelled)\(\)/;

export function hasStatusFunction(expression: string): boolean {
  // 文字列 literal の中は、関数の呼び出しではない
  return STATUS_FUNCTIONS.test(expression.replace(/'[^']*'/g, "''"));
}

function strip(raw: string): string {
  const text = raw.trim();
  const match = /^\$\{\{([\s\S]*)\}\}$/.exec(text);
  return (match?.[1] ?? text).trim();
}

export function evalExpression(raw: string, ctx: ExprContext): boolean {
  const source = strip(raw);
  const tokens =
    source.match(/'[^']*'|&&|\|\||==|!=|[()!]|[A-Za-z0-9_.-]+\(\)|[A-Za-z0-9_.-]+/g) ?? [];
  let index = 0;
  const peek = () => tokens[index];
  const take = () => tokens[index++];
  const value = (token: string): string | boolean => {
    if (token.startsWith("'")) return token.slice(1, -1);
    if (token === "true") return true;
    if (token === "false") return false;
    if (token === "always()") return true;
    if (token === "cancelled()") return false;
    if (token === "success()")
      return ctx.stepOk !== undefined
        ? ctx.stepOk
        : ctx.scope.every((n) => ctx.needs[n] === "success");
    if (token === "failure()")
      return ctx.stepOk !== undefined
        ? !ctx.stepOk
        : ctx.scope.some((n) => ctx.needs[n] === "failure");
    if (token === "github.event_name") return ctx.event;
    const needs = /^needs\.([A-Za-z0-9_-]+)\.result$/.exec(token);
    if (needs?.[1]) return ctx.needs[needs[1]] ?? "";
    throw new Error(`unsupported expression token: ${token}`);
  };
  const primary = (): string | boolean => {
    const token = take();
    if (token === undefined) throw new Error(`unexpected end: ${source}`);
    if (token === "!") return !primary();
    if (token === "(") {
      const inner = or();
      if (take() !== ")") throw new Error(`unbalanced: ${source}`);
      return inner;
    }
    return value(token);
  };
  // Actions の比較: 文字列は大文字小文字を区別しない
  const same = (a: string | boolean, b: string | boolean) =>
    typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;
  const comparison = (): string | boolean => {
    const left = primary();
    if (peek() === "==" || peek() === "!=") {
      const op = take();
      const right = primary();
      return op === "==" ? same(left, right) : !same(left, right);
    }
    return left;
  };
  const and = (): string | boolean => {
    let left = comparison();
    while (peek() === "&&") {
      take();
      const right = comparison();
      left = left ? right : left; // Actions の && は operand を返す
    }
    return left;
  };
  const or = (): string | boolean => {
    let left = and();
    while (peek() === "||") {
      take();
      const right = and();
      left = left ? left : right; // Actions の || は operand を返す
    }
    return left;
  };
  const result = or();
  if (index !== tokens.length) throw new Error(`trailing tokens: ${source}`);
  return Boolean(result);
}

/** job / step の `if` を評価する。`if` が無い、または状態関数を含まないときは暗黙の success() を足す。 */
export function conditionHolds(
  condition: unknown,
  ctx: ExprContext,
  level: "job" | "step" = "job",
): boolean {
  if (typeof condition === "boolean")
    return (
      condition && (level === "step" ? (ctx.stepOk ?? true) : evalExpression("success()", ctx))
    );
  const text = typeof condition === "string" ? condition : "";
  const explicit = text.trim() === "" ? false : hasStatusFunction(text);
  // step の暗黙の success() は同じ job の前の step を指す (needs の結果ではない)
  const implicit = explicit
    ? true
    : level === "step"
      ? (ctx.stepOk ?? true)
      : evalExpression("success()", ctx);
  if (text.trim() === "") return implicit;
  return implicit && evalExpression(text, ctx);
}
