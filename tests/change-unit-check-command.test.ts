import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerChangeUnitCommands } from "../src/cli/change-unit.ts";
import { runGh } from "../src/github/gh-command.ts";

vi.mock("../src/github/gh-command.ts", () => ({ runGh: vi.fn() }));
vi.mock("../src/state-db/index.ts", () => ({
  defaultHarnessDbPath: () => "",
  openHarnessDb: () => ({ close: () => undefined }),
}));
vi.mock("../src/state-db/migration.ts", () => ({ migrate: () => undefined }));

const ghMock = vi.mocked(runGh);

afterEach(() => {
  ghMock.mockReset();
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

/** `ut-tdd change check --issue 2608` を Commander 経由で実行し、stderr と exitCode を返す。 */
async function runCheck(): Promise<{ stderr: string; exitCode: number | undefined }> {
  const program = new Command();
  program.exitOverride();
  registerChangeUnitCommands(program);
  let stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
  process.exitCode = undefined;
  await program.parseAsync(["node", "ut-tdd", "change", "check", "--issue", "2608"]);
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  return { stderr, exitCode };
}

describe("change check exit codes (U-CHGUNIT)", () => {
  it("CANDIDATE-U-CHGUNIT-009 reports gh read failure as gh-unavailable with exit 2, not the verdict exit 1", async () => {
    ghMock.mockRejectedValue(new Error("Command failed: gh issue view 2608 (timed out)"));
    const { stderr, exitCode } = await runCheck();
    expect(exitCode).toBe(2);
    expect(stderr).toBe("gh-unavailable\n");
  });

  it("CANDIDATE-U-CHGUNIT-009 keeps the verdict failure at exit 1 when the body is read", async () => {
    ghMock.mockResolvedValue("# no impact block\n");
    const { stderr, exitCode } = await runCheck();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("no-impact-block");
    expect(stderr).not.toContain("gh-unavailable");
  });
});
