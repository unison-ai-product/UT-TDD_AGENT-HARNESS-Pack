import {
  CODE_SIZE_LIMITS,
  type CodeMeasure,
  type CodeSizeInput,
  type CodeSizeResult,
  type CodeStatementMeasure,
  measureCodeFile,
} from "./code-size.ts";

const FUNCTION_LIMIT = CODE_SIZE_LIMITS.src.functionLines;
const REQUIRED = "code-size-required";
const STALE = "code-size-stale-baseline";

const topicOf = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase() || "split";

/** 案内に出す path の形。省略時は論理名のまま。 */
export interface CodeSizeLayout {
  shown: (path: string) => string;
  testsRoot: string;
}

const LOGICAL_LAYOUT: CodeSizeLayout = { shown: (path) => path, testsRoot: "tests" };

function splitGuidance(measure: CodeMeasure, over: number, testsRoot: string): string {
  const selected: CodeStatementMeasure[] = [];
  let sum = 0;
  for (let index = measure.topLevel.length - 1; index >= 0; index--) {
    if (selected.length > 0 && sum >= over) break;
    const statement = measure.topLevel[index];
    if (!statement) break;
    selected.unshift(statement);
    sum += statement.lines;
  }
  if (!selected.length) return "分ける宣言が無い";
  const list = selected.map((item) => `${item.name} (${item.lines} 行)`).join(", ");
  const topic = topicOf(selected[0]?.name ?? "split");
  if (measure.codeClass === "tests")
    return `宣言 ${list} を ${testsRoot}/${topic}.test.ts へ分ける`;
  const segments = measure.path.split("/");
  const module = segments.slice(1, -1).join("/") || (segments.at(-1) ?? "").replace(/\.\w+$/, "");
  return `宣言 ${list} を src/${module}/${topic}.ts へ移し、対のテストを ${testsRoot}/${topic}.test.ts へ分ける`;
}

export function codeSizeMessages(
  input: CodeSizeInput,
  result: CodeSizeResult,
  layout: CodeSizeLayout = LOGICAL_LAYOUT,
): string[] {
  const sources = new Map(input.sources.map((source) => [source.path, source]));
  const messages: string[] = [];
  for (const item of result.findings) {
    const source = sources.get(item.path);
    if (item.kind !== REQUIRED || !source) {
      messages.push(
        `${layout.shown(item.path)}:${item.kind}:${item.reason}${item.kind === STALE ? " run: ut-tdd code-size sync" : ""}`,
      );
      continue;
    }
    const measure = measureCodeFile(source);
    const row = input.baseline[item.path];
    const lines = row?.lines ?? CODE_SIZE_LIMITS[measure.codeClass].lines;
    const functionExcess = measure.codeClass === "src" ? (row?.functionExcess ?? 0) : 0;
    const excess = measure.functionExcess ?? 0;
    messages.push(
      `${layout.shown(item.path)}:${item.kind}:${item.reason} lines=${measure.lines}/${lines} functionExcess=${excess}/${functionExcess}`,
    );
    const over = measure.lines - lines;
    if (over > 0) messages.push(`  ファイル: ${splitGuidance(measure, over, layout.testsRoot)}`);
    if (excess > functionExcess) {
      for (const fn of measure.overFunctions) {
        messages.push(
          `  関数: ${fn.name} (${fn.line} 行目、${fn.lines}/${FUNCTION_LIMIT} 行) を helper へ分ける`,
        );
      }
    }
  }
  const { checked, over, stale, baseline } = result.summary;
  messages.push(`checked=${checked} over=${over} stale=${stale} baseline=${baseline}`);
  return messages;
}
