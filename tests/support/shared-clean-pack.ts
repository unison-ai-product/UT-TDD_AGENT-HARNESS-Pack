import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitTextTrimmed as git } from "./git.ts";

/**
 * #2583 A: clean Pack と consumer runtime の重い fixture を vitest run (shard) ごとに 1 回だけ作る。
 *
 * 共有 root は dev/tests/global-setup.ts が作って環境変数で渡し、run の最後に消す。最初に必要とした
 * worker が atomic な mkdir lock を取って作り、他の worker は `.ready` を待つ。lock は消さない
 * (作り手が落ちたら待ち側が時間切れで失敗する。残骸を黙って奪わない)。
 * 環境変数が無い (runner 外) ときは process 内だけの root に fallback し、従来と同じ per-file 作成になる。
 */
export const SHARED_FIXTURE_ROOT_ENV = "UT_TDD_SHARED_FIXTURE_ROOT";
const WAIT_LIMIT_MS = 15 * 60_000;
let fallbackRoot: string | undefined;

export function sharedFixtureBase(): string {
  const configured = process.env[SHARED_FIXTURE_ROOT_ENV];
  if (configured) return configured;
  fallbackRoot ??= mkdtempSync(join(tmpdir(), "ut-tdd-shared-fixture-fallback-"));
  return fallbackRoot;
}

export function isSharedFixturePath(path: string): boolean {
  const base = resolve(sharedFixtureBase()).toLowerCase();
  return resolve(path).toLowerCase().startsWith(base);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function claim(dir: string): "owner" | "ready" | "wait" {
  if (existsSync(`${dir}.ready`)) return "ready";
  try {
    mkdirSync(`${dir}.lock`);
    return "owner";
  } catch {
    return existsSync(`${dir}.ready`) ? "ready" : "wait";
  }
}

function timedOut(started: number, name: string): void {
  if (Date.now() - started > WAIT_LIMIT_MS)
    throw new Error(`shared fixture ${name} was not ready within ${WAIT_LIMIT_MS}ms`);
}

export function ensureSharedFixture(name: string, build: (dir: string) => void): string {
  const dir = join(sharedFixtureBase(), name);
  const started = Date.now();
  for (;;) {
    const state = claim(dir);
    if (state === "ready") return dir;
    if (state === "owner") {
      try {
        mkdirSync(dir, { recursive: true });
        build(dir);
        writeFileSync(`${dir}.ready`, "ok\n");
      } catch (error) {
        writeFileSync(`${dir}.failed`, String(error));
        throw error;
      }
      return dir;
    }
    if (existsSync(`${dir}.failed`)) throw new Error(`shared fixture ${name} build failed`);
    timedOut(started, name);
    sleepSync(250);
  }
}

export async function ensureSharedFixtureAsync(
  name: string,
  build: (dir: string) => Promise<void>,
): Promise<string> {
  const dir = join(sharedFixtureBase(), name);
  const started = Date.now();
  for (;;) {
    const state = claim(dir);
    if (state === "ready") return dir;
    if (state === "owner") {
      try {
        mkdirSync(dir, { recursive: true });
        await build(dir);
        writeFileSync(`${dir}.ready`, "ok\n");
      } catch (error) {
        writeFileSync(`${dir}.failed`, String(error));
        throw error;
      }
      return dir;
    }
    if (existsSync(`${dir}.failed`)) throw new Error(`shared fixture ${name} build failed`);
    timedOut(started, name);
    await new Promise((done) => setTimeout(done, 250));
  }
}

/** template から private な作業 clone を作る (object は hardlink、HEAD commit と tree は template と同一)。 */
export function cloneCleanPack(template: string, target: string, repository: string): string {
  rmSync(target, { recursive: true, force: true });
  git(tmpdir(), ["clone", "-q", "--local", "-b", "main", template, target]);
  git(target, ["config", "user.email", "test@example.invalid"]);
  git(target, ["config", "user.name", "UT-TDD Pack parity"]);
  git(target, ["config", "core.autocrlf", "false"]);
  git(target, ["remote", "set-url", "origin", `git@github.com:${repository}.git`]);
  return target;
}
