import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { isIndependentReviewer } from "../shared/review-family.ts";
import { resolveClaudeProjectDir } from "../state-db/token-tracker.ts";

// author と reviewer が private memory の保存先 (store) を共有していないかの判定 (AC-063 c、#2480)。
// 契約: dev/docs/design/harness/L6-function-design/self-review-denial.md §3 §4.2 §4.3
//
// 業務用 memory (`request.memoryId`) は共有してよい入力であり、private な review context の識別子には
// ならない。族が違っても保存先が同じなら blind の前提が崩れるため、family の検査と別に拒否する。

export type PrivateMemoryStoreResult =
  | { readonly ok: true; readonly store: string }
  | { readonly ok: false };

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** `evaluateProviderMemoryWrite` と同じ規則: 区切りは `/`、末尾の区切りは除く、win32 は大文字小文字を畳む。 */
function normalizeStore(path: string, platform: NodeJS.Platform): string {
  const out = path.replace(/[\\/]+$/, "").replace(/\\/g, "/");
  return platform === "win32" ? out.toLowerCase() : out;
}

/**
 * provider の private memory の保存先を実在のディレクトリから導く。推測しない (不在・未対応は解決不能)。
 * author と reviewer の両側を同じ関数で導くので、同じ実体なら同じ値になる。
 */
export function resolvePrivateMemoryStore(input: {
  readonly family: string;
  readonly homeDir: string;
  readonly repoRoot: string;
  readonly platform?: NodeJS.Platform;
}): PrivateMemoryStoreResult {
  const platform = input.platform ?? process.platform;
  const home = input.homeDir.trim();
  const repoRoot = input.repoRoot.trim();
  if (!home || !repoRoot) return { ok: false };
  let candidate: string | undefined;
  if (input.family === "claude") {
    const projectDir = resolveClaudeProjectDir(join(home, ".claude", "projects"), repoRoot);
    candidate = projectDir ? join(projectDir, "memory") : undefined;
  } else if (input.family === "codex") {
    candidate = join(home, ".codex", "memories");
  }
  if (!candidate || !isDirectory(candidate)) return { ok: false };
  try {
    return { ok: true, store: normalizeStore(realpathSync(candidate), platform) };
  } catch {
    return { ok: false };
  }
}

/**
 * author と reviewer の namespace (保存先) が共有かを判定する。reason に値は含めない。
 * 判定順: 解決不能・空、author との一致、業務用 memory の流用。
 */
export function reviewMemoryNamespaceDenial(input: {
  readonly workMemoryId: string;
  readonly authorContextNamespace?: string;
  readonly reviewerContextNamespace?: string;
  readonly authorResolved?: boolean;
  readonly reviewerResolved?: boolean;
}): string | undefined {
  const author = input.authorContextNamespace?.trim();
  const reviewer = input.reviewerContextNamespace?.trim();
  if (!input.authorResolved || !input.reviewerResolved || !author || !reviewer) {
    return "review_memory_namespace_unresolvable";
  }
  if (reviewer === author) return "review_memory_namespace_shared";
  if (reviewer === input.workMemoryId.trim()) return "review_memory_namespace_shared";
  return undefined;
}

export interface ReviewContextNamespaces {
  authorContextNamespace?: string;
  reviewerContextNamespace?: string;
  authorNamespaceResolved: boolean;
  reviewerNamespaceResolved: boolean;
}

export function homeOf(env: Readonly<Record<string, string | undefined>>): string {
  return (process.platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME) ?? "";
}

/**
 * 委譲が attestation に載せる 2 つの namespace。author は呼び出し元の環境、reviewer は
 * 子 process へ実際に渡す環境から、同じ関数で導く。手入力の経路は無い。
 */
export function resolveReviewContextNamespaces(input: {
  readonly authorFamily: string;
  readonly reviewerFamily: string;
  readonly repoRoot: string;
  readonly authorEnv: Readonly<Record<string, string | undefined>>;
  readonly reviewerEnv: Readonly<Record<string, string | undefined>>;
}): ReviewContextNamespaces {
  const author = resolvePrivateMemoryStore({
    family: input.authorFamily,
    homeDir: homeOf(input.authorEnv),
    repoRoot: input.repoRoot,
  });
  const reviewer = resolvePrivateMemoryStore({
    family: input.reviewerFamily,
    homeDir: homeOf(input.reviewerEnv),
    repoRoot: input.repoRoot,
  });
  return {
    ...(author.ok ? { authorContextNamespace: author.store } : {}),
    ...(reviewer.ok ? { reviewerContextNamespace: reviewer.store } : {}),
    authorNamespaceResolved: author.ok,
    reviewerNamespaceResolved: reviewer.ok,
  };
}

/**
 * strict custody の reviewer の拒否。族の拒否が先で、保存先の共有・解決不能はその次 (L6 §4.3)。
 * reason に値は含めない。
 */
export function strictReviewerDenial(
  request: {
    readonly authorFamily: string;
    readonly coAuthorFamilies?: readonly string[];
    readonly memoryId: string;
  },
  attestation: { readonly provider: string } & Partial<ReviewContextNamespaces>,
): string | undefined {
  if (!isIndependentReviewer(request, attestation.provider)) return "same_family_reviewer_denied";
  // 保存先の比較は Claude と Codex の間の規則で、Gemini には当てない (#2274)。
  if (request.authorFamily === "gemini" || attestation.provider === "gemini") return undefined;
  return reviewMemoryNamespaceDenial({
    workMemoryId: request.memoryId,
    authorContextNamespace: attestation.authorContextNamespace,
    reviewerContextNamespace: attestation.reviewerContextNamespace,
    authorResolved: attestation.authorNamespaceResolved,
    reviewerResolved: attestation.reviewerNamespaceResolved,
  });
}
