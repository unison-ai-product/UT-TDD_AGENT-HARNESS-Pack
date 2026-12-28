/**
 * UTV4-AC-111 (d) / U-FCR-015: repository 直下の `ut-tdd.product.json` の存在・形・home の検査 (純関数)。
 * 契約: dev/docs/design/harness/L6-function-design/forward-compat-reservation.md §7。
 * file・git・時刻には触れず、入力の `files` と `projectIdentity` だけを見る。例外は投げず finding で返す。
 * 1 repo の最小の形だけを見る。複数 repo の双方向の登録検査は L4 §6 の範囲で、ここでは扱わない。
 */
export const PRODUCT_MANIFEST_PATH = "ut-tdd.product.json";
export const PRODUCT_MANIFEST_SCHEMA_VERSION = "ut-tdd.product/v1";

export type ProductManifestRule =
  | "product-manifest-missing"
  | "product-manifest-invalid"
  | "product-manifest-home-mismatch";

export interface ProductManifestFinding {
  rule: ProductManifestRule;
  subject: string;
}

export interface ProductManifestInput {
  /** `paths` は tracked の path の一覧。`manifestText` は `ut-tdd.product.json` の text (tracked なとき)。 */
  files: { paths: readonly string[]; manifestText: string | null };
  /** この repo の `repository_identity` (`owner/name`)。 */
  projectIdentity: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function checkProductManifest(input: ProductManifestInput): ProductManifestFinding[] {
  const subject = PRODUCT_MANIFEST_PATH;
  if (!input.files.paths.includes(PRODUCT_MANIFEST_PATH)) {
    return [{ rule: "product-manifest-missing", subject }];
  }
  const text = input.files.manifestText;
  if (text === null) return [{ rule: "product-manifest-invalid", subject }];

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [{ rule: "product-manifest-invalid", subject }];
  }
  if (!isRecord(data) || data.schema_version !== PRODUCT_MANIFEST_SCHEMA_VERSION) {
    return [{ rule: "product-manifest-invalid", subject }];
  }
  if (
    typeof data.home !== "string" ||
    (data.members !== undefined && !isStringList(data.members))
  ) {
    return [{ rule: "product-manifest-invalid", subject }];
  }
  if (data.home !== input.projectIdentity) {
    return [{ rule: "product-manifest-home-mismatch", subject }];
  }
  return [];
}
