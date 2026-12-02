import type { SpawnSyncReturns } from "node:child_process";

export function readCanaryProducerResult(
  producer: SpawnSyncReturns<string>,
  artifactCommit: string,
) {
  if (producer.status !== 0)
    throw new Error(
      `distribution package failed: ${JSON.stringify({
        status: producer.status,
        signal: producer.signal,
        error: producer.error
          ? {
              name: producer.error.name,
              message: producer.error.message,
              code: (producer.error as NodeJS.ErrnoException).code,
            }
          : null,
        stdout: producer.stdout.slice(-4000),
        stderr: producer.stderr.slice(-4000),
      })}`,
    );
  const result = JSON.parse(producer.stdout) as {
    ok: boolean;
    tag: string;
    sourceRevision: string;
    assetDigests: Record<string, string>;
    consumerAnchorDigest: string;
  };
  if (result.ok !== true || result.sourceRevision !== artifactCommit)
    throw new Error(`unexpected producer result: ${producer.stdout}`);
  return result;
}
