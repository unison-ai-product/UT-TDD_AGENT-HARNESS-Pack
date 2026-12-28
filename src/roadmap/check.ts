import {
  type Catalog,
  type Condition,
  type Roadmap,
  type Stage,
  VIOLATION_CODE_ORDER,
  type Violation,
} from "./schema.ts";

type Found = Violation & { index: number };

const EMBEDDED_PATTERNS = [
  /#[0-9]/, // 1. #<数字>
  /\/(?:issues|pull)\/[0-9]/, // 2. URL
  /(?:issue|parent|child)[^\s=]*=[0-9]/i, // 3. --issue=3001 など
  /^[0-9]+$/, // 4. 数字だけの要素
  /[0-9]{3,}/, // 5. 3 桁以上の数字の連なり (版の番号 1.0.0・canary.14 は許す)
];

const hasEmbeddedNumber = (text: string): boolean =>
  EMBEDDED_PATTERNS.some((pattern) => pattern.test(text));

function commandProblem(argv: string[], catalog: Catalog): string | null {
  const [head, second, third] = argv;
  if (head === "ut-tdd")
    return second !== undefined && catalog.cliCommands.has(second)
      ? null
      : `ut-tdd の command が登録されていない: ${second ?? "(なし)"}`;
  if (head === "node") {
    const relative =
      second !== undefined &&
      !/^(?:[A-Za-z]:|[/\\])/.test(second) &&
      !second.split(/[/\\]/).includes("..");
    return relative && catalog.fileExists(second)
      ? null
      : `node の file が repo の相対 path として実在しない: ${second ?? "(なし)"}`;
  }
  if (head === "npm")
    return second === "run" && third !== undefined && catalog.npmScripts.has(third)
      ? null
      : `npm run の script が package.json に無い: ${third ?? "(なし)"}`;
  return `許されない実行体: ${head}`;
}

function conditionFindings(input: {
  stage: Stage;
  index: number;
  field: "entry" | "exit";
  catalog: Catalog;
}): Found[] {
  const { stage, index, field, catalog } = input;
  return stage[field].flatMap((cond: Condition, position) => {
    const path = `stages[${index}].${field}[${position}]`;
    const base = { stage: stage.id, index };
    if (cond.kind === "oracle")
      return catalog.oracleIds.has(cond.id)
        ? []
        : [
            {
              ...base,
              code: "RM-COND-UNKNOWN-ORACLE",
              path: `${path}.id`,
              detail: `宣言された検査 ID に無い: ${cond.id}`,
            },
          ];
    const problems: Found[] = [];
    const problem = commandProblem(cond.argv, catalog);
    if (problem)
      problems.push({
        ...base,
        code: "RM-COND-COMMAND-INVALID",
        path: `${path}.argv`,
        detail: problem,
      });
    cond.argv.forEach((element, k) => {
      if (hasEmbeddedNumber(element))
        problems.push({
          ...base,
          code: "RM-ASSIGN-EMBEDDED",
          path: `${path}.argv[${k}]`,
          detail: `argv に Issue 番号に見える文字列がある: ${element}`,
        });
    });
    return problems;
  });
}

/**
 * 公開のグラフ (`depends_on`) と着手のグラフ (`start_after ?? depends_on`) の循環を、別々に調べる
 * (L6 §3.4。合わせたグラフでは調べない)。工程 id の昇順の最小の点から始めた経路で 1 回ずつ返す。
 */
function cycles(stages: Stage[]): Cycle[] {
  const found = new Map<string, Cycle>();
  collectCycles(
    {
      stages,
      graph: "公開のグラフ",
      edges: (s) => s.depends_on,
      fieldOf: () => "depends_on",
    },
    found,
  );
  collectCycles(
    {
      stages,
      graph: "着手のグラフ",
      edges: (s) => s.start_after ?? s.depends_on,
      fieldOf: (s) => (s.start_after === undefined ? "depends_on" : "start_after"),
    },
    found,
  );
  return [...found.values()];
}

/** 循環の経路と、その経路の最初の辺を持つフィールド (診断の path と detail に出す)。 */
type Cycle = { ring: string[]; field: "depends_on" | "start_after"; graph: string };

type CycleInput = {
  stages: Stage[];
  graph: string;
  edges: (stage: Stage) => string[];
  fieldOf: (stage: Stage) => Cycle["field"];
};

function collectCycles(input: CycleInput, found: Map<string, Cycle>): void {
  const { stages, graph, edges, fieldOf } = input;
  const deps = new Map<string, string[]>();
  const byId = new Map<string, Stage>();
  for (const s of stages)
    if (!deps.has(s.id)) {
      deps.set(s.id, edges(s));
      byId.set(s.id, s);
    }
  const done = new Set<string>();
  const walk = (id: string, stack: string[]): void => {
    const at = stack.indexOf(id);
    if (at >= 0) {
      const loop = stack.slice(at);
      const start = loop.indexOf([...loop].sort()[0]);
      const ring = [...loop.slice(start), ...loop.slice(0, start)];
      const first = byId.get(ring[0]);
      const key = ring.join(",");
      if (first && !found.has(key))
        found.set(key, {
          ring: [...ring, ring[0]],
          field: fieldOf(first),
          graph,
        });
      return;
    }
    if (done.has(id) || !deps.has(id)) return;
    for (const next of deps.get(id) ?? []) walk(next, [...stack, id]);
    done.add(id);
  };
  for (const id of [...deps.keys()].sort()) walk(id, []);
}

/** 意味検査。入力は roadmap と catalog だけ (ネットも command の実行も無い)。同じ入力は同じ順序の出力。 */
export function checkRoadmap(roadmap: Roadmap, catalog: Catalog): Violation[] {
  const { stages } = roadmap;
  const found: Found[] = [];
  const firstIndex = new Map<string, number>();
  const firstParent = new Map<number, string>();
  stages.forEach((stage, index) => {
    const base = { stage: stage.id, index };
    if (firstIndex.has(stage.id))
      found.push({
        ...base,
        code: "RM-ID-DUP",
        path: `stages[${index}].id`,
        detail: `工程 id の重複: ${stage.id}`,
      });
    else firstIndex.set(stage.id, index);
    const ids = new Set(stages.map((s) => s.id));
    for (const field of ["depends_on", "start_after"] as const)
      (stage[field] ?? []).forEach((dep, k) => {
        if (!ids.has(dep))
          found.push({
            ...base,
            code: "RM-DEP-UNKNOWN",
            path: `stages[${index}].${field}[${k}]`,
            detail: `未定義の工程: ${dep}`,
          });
      });
    if (stage.exit.length === 0)
      found.push({
        ...base,
        code: "RM-EXIT-EMPTY",
        path: `stages[${index}].exit`,
        detail: "exit が空",
      });
    const owner = firstParent.get(stage.parent_issue);
    if (owner !== undefined)
      found.push({
        ...base,
        code: "RM-PARENT-DUP",
        path: `stages[${index}].parent_issue`,
        detail: `親 Issue が先の工程 ${owner} と同じ`,
      });
    else firstParent.set(stage.parent_issue, stage.id);
    if (hasEmbeddedNumber(stage.title))
      found.push({
        ...base,
        code: "RM-ASSIGN-EMBEDDED",
        path: `stages[${index}].title`,
        detail: `title に Issue 番号に見える文字列がある: ${stage.title}`,
      });
    found.push(
      ...conditionFindings({ stage, index, field: "entry", catalog }),
      ...conditionFindings({ stage, index, field: "exit", catalog }),
    );
  });
  for (const { ring, field, graph } of cycles(stages)) {
    const index = firstIndex.get(ring[0]) ?? 0;
    found.push({
      code: "RM-CYCLE",
      stage: ring[0],
      index,
      path: `stages[${index}].${field}`,
      detail: `依存の循環 (${graph}、${field}): ${ring.join(", ")}`,
    });
  }
  const order = (code: string) => VIOLATION_CODE_ORDER.indexOf(code as never);
  return found
    .sort(
      (a, b) =>
        a.index - b.index ||
        order(a.code) - order(b.code) ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    )
    .map(({ index: _index, ...violation }) => violation);
}
