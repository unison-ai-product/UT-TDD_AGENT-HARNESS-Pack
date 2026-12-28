import type { ReviewFamily } from "../shared/review-family.ts";
import { reviewerAdmissionDenial } from "./review-admission-check.ts";
import type { Outcome } from "./review-verdict-contract.ts";

/**
 * blind review の packet の入力 (AC-063 b)。diff・oracle・exact head の 3 項目に限り、
 * claim・要約・意図・author の識別・過去の verdict の自由欄を型に持たない。
 */
export interface BlindPacketInput {
  readonly diff: string;
  readonly oracle: string;
  readonly exactHead: string;
}

const ALLOWED_KEYS = ["diff", "oracle", "exactHead"] as const;

/**
 * packet 本文を組む。JSON 由来の入力も受けるため、型だけでなく鍵の集合を実行時にも検査する。
 * 拒否の reason に値は含めず、鍵の名前だけを返す。
 */
export function buildBlindReviewPacket(input: unknown): Outcome<string> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, reasons: ["blind_packet_free_field"] };
  }
  const keys = Object.keys(input);
  const extra = keys.filter((key) => !(ALLOWED_KEYS as readonly string[]).includes(key));
  const missing = ALLOWED_KEYS.filter((key) => !keys.includes(key));
  if (extra.length > 0 || missing.length > 0) {
    return {
      ok: false,
      reasons: ["blind_packet_free_field", ...extra.map((key) => `unexpected_key:${key}`)].concat(
        missing.map((key) => `missing_key:${key}`),
      ),
    };
  }
  const { diff, oracle, exactHead } = input as Record<(typeof ALLOWED_KEYS)[number], unknown>;
  if (typeof diff !== "string" || typeof oracle !== "string" || typeof exactHead !== "string") {
    return { ok: false, reasons: ["blind_packet_free_field"] };
  }
  if (!diff.trim() || !oracle.trim()) return { ok: false, reasons: ["blind_packet_input_empty"] };
  if (!/^[0-9a-f]{7,40}$/i.test(exactHead)) {
    return { ok: false, reasons: ["blind_packet_head_invalid"] };
  }
  return {
    ok: true,
    value: [
      "# blind review packet",
      "",
      "この packet の diff・oracle・exact head だけを根拠に判定してください。",
      "反証を試みた場合は、行頭に `ATTACK:` を付けて 1 行ずつ書いてください。",
      "",
      "## exact head",
      exactHead,
      "",
      "## oracle",
      oracle,
      "",
      "## diff",
      diff,
      "",
    ].join("\n"),
  };
}

/**
 * blind の入口 (AC-063 a)。宛先 reviewer が `reviewerAdmissionDenial` に拒否されるなら、
 * packet を生成せず reason だけ返す。author が自分の review のために組んだ packet を作らない。
 */
export function buildBlindReviewPacketForReviewer(input: {
  readonly packet: unknown;
  readonly authorFamily: ReviewFamily;
  readonly coAuthorFamilies?: readonly ReviewFamily[];
  readonly provider: ReviewFamily;
  readonly model: string;
  readonly authorModel?: string;
}): Outcome<string> {
  const denial = reviewerAdmissionDenial({
    authorFamily: input.authorFamily,
    coAuthorFamilies: input.coAuthorFamilies,
    provider: input.provider,
    model: input.model,
    authorModel: input.authorModel,
  });
  if (denial) return { ok: false, reasons: [denial] };
  return buildBlindReviewPacket(input.packet);
}
