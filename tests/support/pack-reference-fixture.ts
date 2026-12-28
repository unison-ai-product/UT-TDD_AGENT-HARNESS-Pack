// L7 pack-build-inputs §2 CANDIDATE-U-PKBIN-028: a small tree in the moved layout and the C1 bytes
// expected for it, both written by hand (never derived from the production mapping).

// The old directory names are joined so that a repository-wide path rewrite cannot reach them.
const T = ["te", "sts"].join("");
const S = ["scr", "ipts"].join("");
const D = "dev";

export interface PackReferenceFixtureFile {
  readonly source: string;
  readonly c1: string;
  readonly before: string;
  /** Omitted when the C1 bytes equal the source bytes. */
  readonly after?: string;
}

const sample = (up: string) => `// comment ../../src/pkref-a.ts and ${D}/${T}/pkref.test.ts
import { a } from "${up}src/pkref-a.ts";
import type { B } from '${up}src/pkref-b';
export * from "./support/pkref-helper.ts";
export { run } from "../${S}/pkref-run.mjs";
type C = import("${up}src/pkref-a.ts").C;
const lazy = () => import("${up}src/pkref-a.ts?raw#x");
const cjs = require("${up}src/pkref-c.cjs");
const dep = () => import("${up}node_modules/pkref/index.js");
vi.mock("${up}src/pkref-a.ts", () => ({}));
vi.doMock("${up}src/pkref-a.ts");
vi.unmock("${up}src/pkref-a.ts");
vi.doUnmock("${up}src/pkref-a.ts");
const url = new URL("${up}src/pkref-a.ts?q=1", import.meta.url);
const root = new URL("${up}", import.meta.url);
const text = "../../src/pkref-a.ts ${D}/${T}/pkref.test.ts";
const other = new URL("../../src/pkref-a.ts", base);
`;

const vitestConfig = (dir: string) => `import { a } from "./src/pkref-a.ts";
export default {
  note: ["${D}/${T}/kept.ts"],
  test: {
    include: ["${dir}/**/*.test.ts", "src/**/*.test.ts"],
    setupFiles: ["./${dir}/pkref-setup.ts"],
    globalSetup: "${dir}/pkref-global.ts",
    reporters: ["${D}/${T}/kept.ts"],
  },
};
`;

export const PACK_REFERENCE_FIXTURE: readonly PackReferenceFixtureFile[] = [
  {
    source: `${D}/${T}/pkref.test.ts`,
    c1: `${T}/pkref.test.ts`,
    before: sample("../../"),
    after: sample("../"),
  },
  {
    source: `${D}/${T}/support/pkref-helper.ts`,
    c1: `${T}/support/pkref-helper.ts`,
    before: 'export { a } from "../../../src/pkref-a.ts";\nexport * from "../pkref-setup.ts";\n',
    after: 'export { a } from "../../src/pkref-a.ts";\nexport * from "../pkref-setup.ts";\n',
  },
  {
    source: `${D}/${T}/pkref-setup.ts`,
    c1: `${T}/pkref-setup.ts`,
    before: "export const setup = 1;\n",
  },
  {
    source: `${D}/${T}/pkref-global.ts`,
    c1: `${T}/pkref-global.ts`,
    before: "export const setup = 2;\n",
  },
  {
    source: `${D}/${T}/pkref-view.tsx`,
    c1: `${T}/pkref-view.tsx`,
    before: 'import { a } from "../../src/pkref-a.ts";\nexport const View = () => <p>{a}</p>;\n',
    after: 'import { a } from "../src/pkref-a.ts";\nexport const View = () => <p>{a}</p>;\n',
  },
  {
    source: `${D}/${S}/pkref-run.mjs`,
    c1: `${S}/pkref-run.mjs`,
    before: 'import "../../src/pkref-a.ts";\nexport const run = 1;\n',
    after: 'import "../src/pkref-a.ts";\nexport const run = 1;\n',
  },
  {
    source: `${D}/${S}/pkref-legacy.js`,
    c1: `${S}/pkref-legacy.js`,
    before: 'export * from "../../src/pkref-a.ts";\n',
    after: 'export * from "../src/pkref-a.ts";\n',
  },
  {
    source: "src/pkref-a.ts",
    c1: "src/pkref-a.ts",
    before: `export { run as a } from "../${D}/${S}/pkref-run.mjs";\nexport type C = 1;\n`,
    after: `export { run as a } from "../${S}/pkref-run.mjs";\nexport type C = 1;\n`,
  },
  { source: "src/pkref-b.ts", c1: "src/pkref-b.ts", before: "export type B = 1;\n" },
  {
    source: "src/pkref-c.cjs",
    c1: "src/pkref-c.cjs",
    before: `module.exports = require("../${D}/${S}/pkref-legacy.js");\n`,
    after: `module.exports = require("../${S}/pkref-legacy.js");\n`,
  },
  {
    source: "vitest.config.ts",
    c1: "vitest.config.ts",
    before: vitestConfig(`${D}/${T}`),
    after: vitestConfig(T),
  },
  {
    source: "tsconfig.json",
    c1: "tsconfig.json",
    before: `{\n  "note": "${D}/${T}",\n  "include": ["src/**/*.ts", "${D}/${T}/**/*.ts", "${D}/${S}"]\n}\n`,
    after: `{\n  "note": "${D}/${T}",\n  "include": ["src/**/*.ts", "${T}/**/*.ts", "${S}"]\n}\n`,
  },
  {
    source: "biome.json",
    c1: "biome.json",
    before: `{ "files": { "includes": ["**", "!${D}/${T}/support/**"] }, "note": "${D}/${T}" }\n`,
    after: `{ "files": { "includes": ["**", "!${T}/support/**"] }, "note": "${D}/${T}" }\n`,
  },
  {
    source: `product/parts/skills/pkref/SKILL.md`,
    c1: `${["ski", "lls"].join("")}/pkref/SKILL.md`,
    before: `[link](../../../../${D}/${T}/pkref.test.ts) ${D}/${T}\n`,
  },
];

export const PACK_REFERENCE_PACKAGE_JSON = {
  source: `{"name":"pkref","files":["${D}/${T}"],"scripts":{"check":"node ${D}/${S}/pkref-run.mjs --dir ${D}/${T} src"}}\n`,
  checkScript: `node ${S}/pkref-run.mjs --dir ${T} src`,
  files: [`${D}/${T}`],
};

/** The artifact whose references carry the rejected cases of CANDIDATE-U-PKBIN-030..033. */
export const PACK_REFERENCE_BROKEN = {
  source: `${D}/${T}/pkref-broken.ts`,
  c1: `${T}/pkref-broken.ts`,
  before: 'import "../../src/pkref-missing.ts";\n',
};
export const PACK_REFERENCE_DIRS = { tests: T, scripts: S };
