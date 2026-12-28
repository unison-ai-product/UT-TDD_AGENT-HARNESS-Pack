import { posix } from "node:path";

export const gatePass = `
| Gate | Status | Evidence |
|---|---|---|
| G6 | PASS | A-200 |
`;

export const gateNotReached = `
| Gate | Status | Evidence |
|---|---|---|
| G6 | not reached | - |
`;

// L7 fixture の置き場と pair_artifact は同じ文字列から導く。再編の変換が書き換えても食い違わない。
export const L7_UNIT_PATH = "dev/docs/test-design/harness/L7-unit/L7-unit-test-design.md";
export const L7_DIR = posix.dirname(L7_UNIT_PATH);
