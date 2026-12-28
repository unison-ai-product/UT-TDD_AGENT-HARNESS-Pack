import { acquireDirectoryLock, DirectoryLockBusyError } from "../shared/directory-lock.ts";
import { NodeBootstrapError } from "./node-bootstrap-path.ts";

/** publish lease を取る。持ち主の process が死んだ lease は引き継ぎ、生きた lease は奪わない。 */
export function acquireNodePublishLease(path: string): void {
  try {
    acquireDirectoryLock(path);
  } catch (error) {
    if (!(error instanceof DirectoryLockBusyError))
      throw new NodeBootstrapError("publish-lease-unavailable");
    const busy = new NodeBootstrapError("publish-lease-busy");
    busy.message = `publish-lease-busy: ${error.message}`;
    throw busy;
  }
}
