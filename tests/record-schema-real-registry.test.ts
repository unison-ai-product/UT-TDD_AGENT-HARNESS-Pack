import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  requireRecordSchemaModule,
  type SchemaRegistry,
} from "./support/record-schema-compat-fixture.ts";
import { headSnapshotRoot } from "./support/workspace-roots.ts";

const registryPath = "dev/docs/governance/record-schema-registry.json";
const root = headSnapshotRoot();

function readRealRegistry(): SchemaRegistry {
  return JSON.parse(readFileSync(join(root, registryPath), "utf8")) as SchemaRegistry;
}

type GitRun = (...args: string[]) => string;

// origin/main の登録簿。null (基点なし) にしてよいのは「ref が無い」と「基点 tree に path が無い」の 2 つだけ。
// ref も path もあるのに読めない (bad object・壊れた blob・その他の git エラー) 場合は投げて test を落とす。
function readBaseRegistryWith(git: GitRun): unknown {
  const base = "origin/main";
  try {
    git("rev-parse", "--verify", "--quiet", `${base}^{commit}`);
  } catch (error) {
    // --verify --quiet は ref が無いときだけ status 1 で無出力に終わる。他の失敗は伝播する。
    if ((error as { status?: unknown }).status === 1) return null;
    throw error;
  }
  if (git("ls-tree", base, "--", registryPath).trim() === "") return null;
  return JSON.parse(git("show", `${base}:${registryPath}`));
}

function readBaseRegistry(): unknown {
  return readBaseRegistryWith((...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
  );
}

const exists = (path: string) => existsSync(join(root, path));

describe("record schema real registry", () => {
  describe("U-RECSCHEMA-024", () => {
    it("(a) the real registry is valid, (b) its bump from origin/main is allowed", async () => {
      const { validateSchemaRegistry, checkWritableBump } = await requireRecordSchemaModule();
      const real = readRealRegistry();
      expect(validateSchemaRegistry(real)).toEqual([]);
      expect(checkWritableBump(readBaseRegistry(), real, { exists })).toEqual([]);
    });

    it("(c) a writable_version bump without migration_ref is denied, even when families is empty", async () => {
      const { checkWritableBump } = await requireRecordSchemaModule();
      const real = readRealRegistry();
      const prev: SchemaRegistry = structuredClone(real);
      if (prev.families.length === 0) {
        prev.families.push({
          schema_id: "synthetic-family",
          readable_versions: [1],
          writable_version: 1,
          migration_ref: null,
        });
      }
      const next: SchemaRegistry = structuredClone(prev);
      const family = next.families[0];
      if (!family) throw new Error("family required");
      family.writable_version += 1;
      family.readable_versions = [...family.readable_versions, family.writable_version];
      family.migration_ref = null;
      expect(checkWritableBump(prev, next, { exists })).toEqual([
        {
          rule: "record-schema-bump-denied",
          subject: family.schema_id,
          reason: "migration-ref-absent",
        },
      ]);
    });
  });

  describe("base registry read narrowing", () => {
    const registryText = '{"registry_revision":1,"families":[]}';
    const gitError = (status: number, stderr = "") =>
      Object.assign(new Error("git failed"), { status, stderr });
    const fakeGit =
      (handlers: Record<string, () => string>): GitRun =>
      (...args) => {
        const handler = handlers[args[0] ?? ""];
        if (!handler) throw new Error(`unexpected git ${args.join(" ")}`);
        return handler();
      };
    const refPresent = () => "abc123";
    const pathPresent = () => `100644 blob abc	${registryPath}`;

    it("a missing ref or a path absent from the base tree is the only case that maps to null", () => {
      expect(
        readBaseRegistryWith(
          fakeGit({
            "rev-parse": () => {
              throw gitError(1);
            },
          }),
        ),
      ).toBeNull();
      expect(
        readBaseRegistryWith(fakeGit({ "rev-parse": refPresent, "ls-tree": () => "" })),
      ).toBeNull();
    });

    it("an existing base is read and parsed", () => {
      expect(
        readBaseRegistryWith(
          fakeGit({ "rev-parse": refPresent, "ls-tree": pathPresent, show: () => registryText }),
        ),
      ).toEqual({ registry_revision: 1, families: [] });
    });

    it("a read failure of an existing base (bad object, corrupt blob, other git errors) propagates", () => {
      const badObject = () => {
        throw gitError(128, "fatal: bad object abc");
      };
      expect(() =>
        readBaseRegistryWith(
          fakeGit({ "rev-parse": refPresent, "ls-tree": pathPresent, show: badObject }),
        ),
      ).toThrow("git failed");
      expect(() =>
        readBaseRegistryWith(fakeGit({ "rev-parse": refPresent, "ls-tree": badObject })),
      ).toThrow("git failed");
      expect(() => readBaseRegistryWith(fakeGit({ "rev-parse": badObject }))).toThrow("git failed");
      expect(() =>
        readBaseRegistryWith(
          fakeGit({ "rev-parse": refPresent, "ls-tree": pathPresent, show: () => "{broken" }),
        ),
      ).toThrow();
    });
  });
});
