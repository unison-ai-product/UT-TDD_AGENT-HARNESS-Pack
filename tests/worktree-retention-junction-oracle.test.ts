import { describe, it } from "vitest";

import {
  calibrateJunctionMoveOrder,
  calibrateJunctionMutation,
} from "./support/worktree-retention-junction.ts";

describe("#661 S5 isolated junction oracle calibration", () => {
  it.skipIf(process.platform !== "win32")(
    "observes unlink, confirmed absence, then rename while preserving the primary sentinel",
    calibrateJunctionMoveOrder,
  );

  it.skipIf(process.platform !== "win32")(
    "rejects rename mutations after unlink failure or unconfirmed absence",
    () => {
      calibrateJunctionMutation("unlink-failed");
      calibrateJunctionMutation("absence-unconfirmed");
    },
  );
});
