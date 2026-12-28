import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readPointer } from "./consumer-runtime-filesystem.ts";
import {
  type CommittedConsumerRuntimePrior,
  readCommittedConsumerRuntimePrior,
} from "./consumer-runtime-install.ts";

/** 使えない active runtime を、検証済みの Release で置き換えるときの条件。 */
export interface ConsumerRuntimeRebuild {
  /** 使えないと判定したときの active.json。lock を取った後も同じ内容のときだけ置き換える。 */
  readonly pointerBytes: Buffer;
  /** 置き換えられる世代。記録の版の検査は、版上げと同じくこの世代の snapshot で行う。 */
  readonly generationId: string;
  /** 残っている bundle と重ならない番号。古い bundle は消さない。 */
  readonly attempt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** pointer の絶対 path は使わず、この runtime root の中の同じ名前の bundle だけを読む。 */
function localIdentity(runtimeRoot: string, pointerBytes: Buffer): Record<string, unknown> | null {
  try {
    const pointer: unknown = JSON.parse(pointerBytes.toString("utf8"));
    if (!isRecord(pointer) || typeof pointer.bundle_path !== "string") return null;
    // 別の OS で書かれた path でも名前を取り出せるよう、区切りを揃える。
    const bundlePath = pointer.bundle_path.replaceAll("\\", "/");
    const manifest: unknown = JSON.parse(
      readFileSync(
        join(
          runtimeRoot,
          "bundles",
          basename(dirname(bundlePath)),
          basename(bundlePath),
          "bundle-manifest.json",
        ),
        "utf8",
      ),
    );
    return isRecord(manifest) && isRecord(manifest.identity) ? manifest.identity : null;
  } catch {
    return null;
  }
}

function nextAttempt(runtimeRoot: string, operationId: string): number {
  const directory = join(runtimeRoot, "bundles", operationId);
  if (!existsSync(directory)) return 1;
  const used = readdirSync(directory).map((name) => Number(/^attempt-(\d+)-/.exec(name)?.[1] ?? 0));
  return Math.max(0, ...used) + 1;
}

/** 読めない原因が権限や I/O の失敗なら、壊れているとは言えない。 */
function unavailable(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return code !== undefined && code !== "ENOENT" && code !== "ENOTDIR";
}

/**
 * active runtime を読む。導入先の移動・複製や file の破損で使えないときは、作り直しの条件を返す。
 * product と世代を手元の manifest で確かめられないときは、作り直さずに元の拒否を投げる。
 */
export function readActiveConsumerRuntime(input: {
  readonly consumerRoot: string;
  readonly runtimeRoot: string;
  readonly productId: string;
  readonly operationId: string;
}): { readonly prior?: CommittedConsumerRuntimePrior; readonly rebuild?: ConsumerRuntimeRebuild } {
  const pointerPath = join(input.runtimeRoot, "activation", "active.json");
  if (!existsSync(pointerPath)) return {};
  try {
    const prior = readCommittedConsumerRuntimePrior(input);
    if (prior.bundle.identity.product_id !== input.productId)
      throw new Error("consumer_runtime_receipt_mismatch");
    return { prior };
  } catch (error) {
    if (unavailable(error)) throw error;
    const pointer = readPointer(pointerPath);
    const identity = pointer && localIdentity(input.runtimeRoot, pointer.bytes);
    if (
      !pointer ||
      identity?.product_id !== input.productId ||
      typeof identity.generation_id !== "string"
    )
      throw error;
    return {
      rebuild: {
        pointerBytes: pointer.bytes,
        generationId: identity.generation_id,
        attempt: nextAttempt(input.runtimeRoot, input.operationId),
      },
    };
  }
}
