/**
 * 2.0.0 互換の予約: 保存先の具象実装の import 限定。UTV4-AC-111 (b)。
 * 契約: dev/docs/design/harness/L6-function-design/forward-compat-reservation.md §5。
 * 純関数。file・process・時刻に触れず、入力を書き換えず、例外を投げない。
 */

import { compareCodePoints } from "./forward-compat-record-provenance.ts";

export interface StorageImport {
  /** importer の path */
  from: string;
  /** 解決済みの import 先の path */
  specifier: string;
}

export interface StorageImportConfig {
  interface_module: string;
  implementations: string[];
  allowed_importers: string[];
}

export interface StorageImportFinding {
  rule: string;
  subject: string;
}

export interface StorageImportInput {
  imports: StorageImport[];
  config: StorageImportConfig;
}

/** 具象実装の import を、許可された importer 以外から禁じる。implementations が空なら検査を止める。 */
export function checkStorageImports(input: StorageImportInput): StorageImportFinding[] {
  const { implementations, allowed_importers: allowed } = input.config;
  if (implementations.length === 0) return [{ rule: "storage-config-empty", subject: "config" }];
  const impls = new Set(implementations);
  const allowedSet = new Set(allowed);
  return input.imports
    .filter((item) => impls.has(item.specifier) && !allowedSet.has(item.from))
    .map((item) => ({ rule: "storage-direct-import", subject: item.from }))
    .sort((a, b) => compareCodePoints(a.subject, b.subject));
}
