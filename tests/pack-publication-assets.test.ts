import { createHash } from "node:crypto";
import { constants, gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type {
  PublicationArtifact,
  PublicationReleaseIdentity,
} from "../src/schema/release-manifest.ts";
import { AUTHORING_TEMPLATE_ARTIFACT_PATHS } from "../src/setup/authoring-template-inventory.ts";
import {
  buildPackPublicationAssets,
  derivePackPublicationAssets,
} from "../src/setup/pack-publication-assets.ts";

vi.mock("node:zlib", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:zlib")>();
  return { ...actual, gzipSync: vi.fn(actual.gzipSync) };
});

const releaseId = `rel-sha256:${"1".repeat(64)}`;

function digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function fixture(content = Buffer.from("hi\n"), destinationPath = "a.txt") {
  const artifact: PublicationArtifact = {
    sourcePath: "src/a.txt",
    destinationPath,
    mode: "100644",
    size: content.length,
    contentDigest: digest(content),
  };
  const release: PublicationReleaseIdentity = {
    releaseId,
    materializerVersion: "v2",
    artifactSourceCommit: "a".repeat(40),
    artifactSetDigest: `sha256:${"2".repeat(64)}`,
    artifactInventoryDigest: `sha256:${"3".repeat(64)}`,
    releaseAssetInventoryDigest: `sha256:${"4".repeat(64)}`,
    releaseRecordDigest: `sha256:${"5".repeat(64)}`,
    artifacts: [artifact],
  };
  return { release, entries: [{ ...artifact, content }] };
}

type ProjectionEntry = PublicationArtifact & { readonly content: Uint8Array };

function authoringProjectionFixture(): {
  release: PublicationReleaseIdentity;
  entries: ProjectionEntry[];
} {
  const entries = AUTHORING_TEMPLATE_ARTIFACT_PATHS.map((destinationPath) => {
    const content = Buffer.from(`${destinationPath}\n`);
    return {
      sourcePath: destinationPath,
      destinationPath,
      mode: "100644" as const,
      size: content.length,
      contentDigest: digest(content),
      content,
    };
  }).sort((left, right) =>
    Buffer.compare(Buffer.from(left.destinationPath), Buffer.from(right.destinationPath)),
  );
  const artifacts = entries.map(({ content: _content, ...artifact }) => artifact);
  return {
    release: {
      releaseId,
      materializerVersion: "1",
      artifactSourceCommit: "a".repeat(40),
      artifactSetDigest: `sha256:${"2".repeat(64)}`,
      artifactInventoryDigest: `sha256:${"3".repeat(64)}`,
      releaseAssetInventoryDigest: `sha256:${"4".repeat(64)}`,
      releaseRecordDigest: `sha256:${"5".repeat(64)}`,
      artifacts,
    },
    entries,
  };
}

const PACK_GZIP_OPTIONS = {
  level: 9,
  memLevel: 9,
  windowBits: 15,
  strategy: constants.Z_DEFAULT_STRATEGY,
} as const;

/** 環境に依らず同じ bytes になる擬似乱数列 (圧縮できない部分)。 */
function noise(length: number): Buffer {
  const blocks: Buffer[] = [];
  for (let index = 0; index * 32 < length; index += 1)
    blocks.push(createHash("sha256").update(`pack-gzip-${index}`).digest());
  return Buffer.concat(blocks).subarray(0, length);
}

/** 32 KiB の窓を越え、反復と非反復の entry を含む固定の release。 */
function goldenFixture() {
  const random = noise(40_000);
  const text = Buffer.from(
    Array.from(
      { length: 1_500 },
      (_, line) => `line ${line % 97}: pack publication ${line}\n`,
    ).join(""),
  );
  const entries = (
    [
      ["a-noise.bin", random],
      ["b-text.txt", text],
      // 16 KiB を超えて 32 KiB 未満の距離の反復 (windowBits の違いが出る)。
      ["c-repeat.bin", Buffer.concat([random.subarray(0, 20_000), random.subarray(0, 20_000)])],
    ] as const
  ).map(([path, content]) => ({
    sourcePath: path,
    destinationPath: path,
    mode: "100644" as const,
    size: content.length,
    contentDigest: digest(content),
    content,
  }));
  return {
    release: {
      ...fixture().release,
      artifacts: entries.map(({ content: _content, ...artifact }) => artifact),
    },
    entries,
  };
}

function derived(input: Parameters<typeof derivePackPublicationAssets>[0]) {
  const result = derivePackPublicationAssets(input);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

const GOLDEN = {
  size: 68493,
  tarball: "sha256:825d1f49fe88148901a0e3e05045a68724a9ba790f38dd6ae75c68995932f296",
  checksum: "sha256:2749e90f07b3a243e55b3296d1cbe5d28137ccd98df8e8fa2a2d7aa4dcf184d4",
  inventory: "sha256:26031ce7f33e49d01d90edcdd47b2fb660fcbc7cc2af20175090f9c6f5620c2c",
};

describe("Pack publication deterministic assets", () => {
  it("U-PACKASSET-001: pins a single-entry archive to literal golden identities", () => {
    const result = derivePackPublicationAssets(fixture());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.tarball.name).toBe(`ut-tdd-pack-${"1".repeat(64)}.tar.gz`);
    expect(result.value.checksum.name).toBe(`${result.value.tarball.name}.sha256`);
    expect(result.value.tarball.bytes.length).toBe(86);
    expect(result.value.tarball.contentDigest).toBe(
      "sha256:6eb1c589e118db504e9c4a7f0a0d1d218e1e5484bc4c1e412216ec97d34502e9",
    );
    expect(result.value.checksum.bytes.toString("utf8")).toBe(
      `6eb1c589e118db504e9c4a7f0a0d1d218e1e5484bc4c1e412216ec97d34502e9  ${result.value.tarball.name}\n`,
    );
    expect(result.value.releaseAssetInventoryDigest).toBe(
      "sha256:03a897c8afe053d04114b958f1807d433ffb10933c6691b67911ca3f0a45a327",
    );
    expect(buildPackPublicationAssets(fixture())).toEqual({
      ok: false,
      error: "asset_inventory_mismatch",
    });
    const attested = buildPackPublicationAssets({
      ...fixture(),
      release: {
        ...fixture().release,
        releaseAssetInventoryDigest: result.value.releaseAssetInventoryDigest,
      },
    });
    expect(attested.ok).toBe(true);
  });

  it("U-PACKASSET-002: keeps UTF-8 ustar paths and large content deterministic", () => {
    const content = Buffer.alloc(65_536, 0xa5);
    const input = fixture(content, `${"p".repeat(120)}/日本語.bin`);
    const first = derivePackPublicationAssets(input);
    const second = derivePackPublicationAssets(input);
    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.tarBytes.subarray(345, 466).toString("utf8")).toBe(
      `${"p".repeat(120)}${"\0"}`,
    );
    expect(gunzipSync(first.value.tarball.bytes)).toEqual(first.value.tarBytes);
    expect(first.value.tarball.size).toBe(178);
    expect(first.value.tarball.contentDigest).toBe(
      "sha256:4aab664713e31cbe93d1169a0d05944fb8044d254bf681adb2cf8679bb958469",
    );
  });

  it("U-PACKASSET-003: rejects identity, mode, size, content, order, and duplicate mutations", () => {
    const base = fixture();
    const mutations = [
      [{ ...base.entries[0], destinationPath: "b.txt" }],
      [{ ...base.entries[0], mode: "100755" as const }],
      [{ ...base.entries[0], size: 4 }],
      [{ ...base.entries[0], content: Buffer.from("ho\n") }],
    ];
    for (const entries of mutations) {
      expect(derivePackPublicationAssets({ release: base.release, entries })).toEqual({
        ok: false,
        error: "artifact_mismatch",
      });
    }
    const first = fixture(Buffer.from("one\n"), "a.txt");
    const secondArtifact: PublicationArtifact = {
      sourcePath: "src/b.txt",
      destinationPath: "b.txt",
      mode: "100644",
      size: 4,
      contentDigest: digest(Buffer.from("two\n")),
    };
    const secondEntry = { ...secondArtifact, content: Buffer.from("two\n") };
    const ordered = {
      release: {
        ...first.release,
        artifacts: [first.release.artifacts[0], secondArtifact],
      },
      entries: [first.entries[0], secondEntry],
    };
    expect(derivePackPublicationAssets(ordered).ok).toBe(true);
    expect(
      derivePackPublicationAssets({
        release: { ...ordered.release, artifacts: [secondArtifact, first.release.artifacts[0]] },
        entries: [secondEntry, first.entries[0]],
      }),
    ).toEqual({ ok: false, error: "artifact_mismatch" });
    expect(
      derivePackPublicationAssets({
        release: {
          ...ordered.release,
          artifacts: [first.release.artifacts[0], first.release.artifacts[0]],
        },
        entries: [first.entries[0], first.entries[0]],
      }),
    ).toEqual({ ok: false, error: "artifact_mismatch" });
    const sourceDuplicateArtifact = {
      ...secondArtifact,
      sourcePath: first.release.artifacts[0].sourcePath,
    };
    expect(
      derivePackPublicationAssets({
        release: {
          ...ordered.release,
          artifacts: [first.release.artifacts[0], sourceDuplicateArtifact],
        },
        entries: [first.entries[0], { ...sourceDuplicateArtifact, content: Buffer.from("two\n") }],
      }),
    ).toEqual({ ok: false, error: "artifact_mismatch" });
  });

  it("U-PACKASSET-004: rejects unsafe paths even when the caller bypasses manifest parsing", () => {
    const base = fixture();
    const artifact = { ...base.release.artifacts[0], destinationPath: "../escape.txt" };
    expect(
      derivePackPublicationAssets({
        release: { ...base.release, artifacts: [artifact] },
        entries: [{ ...base.entries[0], destinationPath: "../escape.txt" }],
      }),
    ).toEqual({ ok: false, error: "unsupported_path" });
  });

  it("U-PACKASSET-004: rejects ustar-unrepresentable and unsupported publication entries", () => {
    const tooLong = fixture(Buffer.from("x"), "x".repeat(101));
    expect(derivePackPublicationAssets(tooLong)).toEqual({
      ok: false,
      error: "unsupported_path",
    });
    const symlink = fixture();
    const release = {
      ...symlink.release,
      artifacts: [{ ...symlink.release.artifacts[0], mode: "120000" }],
    } as unknown as PublicationReleaseIdentity;
    expect(derivePackPublicationAssets({ release, entries: symlink.entries })).toEqual({
      ok: false,
      error: "unsupported_entry",
    });
  });

  it("U-PACKASSET-005: emits exact fixed gzip and ustar header fields", () => {
    const result = derivePackPublicationAssets(fixture());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect([...result.value.tarball.bytes.subarray(0, 10)]).toEqual([
      0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 2, 255,
    ]);
    expect(result.value.tarBytes.subarray(0, 6).toString("utf8")).toBe("a.txt\0");
    expect(result.value.tarBytes.subarray(100, 108).toString("ascii")).toBe("0100644\0");
    expect(result.value.tarBytes.subarray(108, 116).toString("ascii")).toBe("0000000\0");
    expect(result.value.tarBytes.subarray(116, 124).toString("ascii")).toBe("0000000\0");
    expect(result.value.tarBytes.subarray(124, 136).toString("ascii")).toBe("00000000003\0");
    expect(result.value.tarBytes.subarray(136, 148).toString("ascii")).toBe("00000000000\0");
    expect(result.value.tarBytes[156]).toBe(0x30);
    expect([...result.value.tarBytes.subarray(257, 265)]).toEqual([
      0x75, 0x73, 0x74, 0x61, 0x72, 0, 0x30, 0x30,
    ]);
    expect(result.value.tarBytes.subarray(512, 515).toString("utf8")).toBe("hi\n");
    expect(gunzipSync(result.value.tarball.bytes)).toEqual(result.value.tarBytes);
    expect(result.value.tarBytes.subarray(-1_024).equals(Buffer.alloc(1_024))).toBe(true);
    for (const offset of [3, 10, result.value.tarball.bytes.length - 8]) {
      const mutated = Buffer.from(result.value.tarball.bytes);
      mutated[offset] ^= 1;
      expect(digest(mutated)).not.toBe(result.value.tarball.contentDigest);
    }
  });

  it("U-PACKASSET-006: rejects missing and manifest-external entries without fallback", () => {
    const base = fixture();
    expect(derivePackPublicationAssets({ release: base.release, entries: [] })).toEqual({
      ok: false,
      error: "artifact_mismatch",
    });
    expect(
      derivePackPublicationAssets({
        release: base.release,
        entries: [...base.entries, { ...base.entries[0], destinationPath: "extra.txt" }],
      }),
    ).toEqual({ ok: false, error: "artifact_mismatch" });

    const projection = authoringProjectionFixture();
    expect(derivePackPublicationAssets(projection).ok).toBe(true);
    const expectProjectionMutationDenied = (
      mutate: (entry: ProjectionEntry) => ProjectionEntry,
    ) => {
      const entries = projection.entries.map((entry, index) =>
        index === 0 ? mutate(entry) : entry,
      );
      const artifacts = entries.map(({ content: _content, ...artifact }) => artifact);
      expect(
        derivePackPublicationAssets({
          release: { ...projection.release, artifacts },
          entries,
        }),
      ).toEqual({ ok: false, error: "artifact_mismatch" });
    };
    expectProjectionMutationDenied((entry) => ({ ...entry, sourcePath: ".ut-tdd/harness.db" }));
    // 退役した team projection を 1 面だけ要求する変異 (CANDIDATE-U-TEAMRET-005)。
    expectProjectionMutationDenied((entry) => ({
      ...entry,
      sourcePath: ".ut-tdd/teams/example-review-team.yaml",
      destinationPath: "docs/templates/team/example-review-team.yaml",
    }));
    expectProjectionMutationDenied((entry) => ({ ...entry, mode: "100755" }));
    expectProjectionMutationDenied((entry) => {
      const content = Buffer.alloc(entry.content.length, 0);
      return { ...entry, content, contentDigest: digest(content) };
    });
    expectProjectionMutationDenied((entry) => ({ ...entry, size: entry.size + 1 }));
  });

  it("U-PACKASSET-007: pins a window-crossing archive to literal golden identities", () => {
    const value = derived(goldenFixture());
    expect(value.tarBytes.length).toBeGreaterThan(65_536);
    expect({
      size: value.tarball.size,
      tarball: value.tarball.contentDigest,
      checksum: value.checksum.contentDigest,
      inventory: value.releaseAssetInventoryDigest,
    }).toEqual(GOLDEN);
  });

  it("U-PACKASSET-008: compresses the same input to the same bytes on separate calls", () => {
    expect(
      derived(goldenFixture()).tarball.bytes.equals(derived(goldenFixture()).tarball.bytes),
    ).toBe(true);
  });

  it("U-PACKASSET-009: emits the fixed ten byte gzip header regardless of the host OS", () => {
    expect([...derived(goldenFixture()).tarball.bytes.subarray(0, 10)]).toEqual([
      0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 2, 255,
    ]);
  });

  it("U-PACKASSET-010: compresses the tar and restores it byte for byte", () => {
    const value = derived(goldenFixture());
    expect(gunzipSync(value.tarball.bytes).equals(value.tarBytes)).toBe(true);
    expect(value.tarball.size).toBeLessThan(value.tarBytes.length);
  });

  it("U-PACKASSET-011: changes the golden bytes when any one gzip parameter differs", async () => {
    const actual = await vi.importActual<typeof import("node:zlib")>("node:zlib");
    expect(derived(goldenFixture()).tarball.contentDigest).toBe(GOLDEN.tarball);
    for (const mutation of [
      { level: 8 },
      { memLevel: 8 },
      { windowBits: 14 },
      { strategy: constants.Z_FILTERED },
    ]) {
      vi.mocked(gzipSync).mockImplementationOnce((bytes, options) =>
        actual.gzipSync(bytes, { ...options, ...mutation }),
      );
      expect(derived(goldenFixture()).tarball.contentDigest, JSON.stringify(mutation)).not.toBe(
        GOLDEN.tarball,
      );
    }
  });

  it("U-PACKASSET-012: refuses to derive assets on an unreviewed Node", () => {
    expect(derivePackPublicationAssets(fixture()).ok).toBe(true);
    const version = Object.getOwnPropertyDescriptor(process, "version");
    if (!version) throw new Error("process.version descriptor is missing");
    try {
      Object.defineProperty(process, "version", { ...version, value: "v0.0.0" });
      expect(derivePackPublicationAssets(fixture())).toEqual({
        ok: false,
        error: "unreviewed_toolchain",
      });
    } finally {
      Object.defineProperty(process, "version", version);
    }
  });

  it("U-PACKASSET-012: runs on the zlib bundled with the reviewed Node", () => {
    // Node の固定を上げるときに、golden の差分とあわせて確かめて直す。
    expect(process.versions.zlib).toBe("1.3.2.1-motley-285e94b");
  });

  it("U-PACKASSET-015: passes all four parameters to the single gzip call", () => {
    vi.mocked(gzipSync).mockClear();
    derived(goldenFixture());
    expect(vi.mocked(gzipSync).mock.calls.map((call) => call[1])).toStrictEqual([
      PACK_GZIP_OPTIONS,
    ]);
  });
});
