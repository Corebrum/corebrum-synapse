import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { runBounded } from "../util/sensor-pack.js";

describe("runBounded", () => {
  it("returns stdout when the child exits", async () => {
    const result = await runBounded("bash", ["-c", "echo hello-bound"], 2000);
    assert.equal(result.timedOut, false);
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /hello-bound/);
  });

  it("returns when the child ignores SIGTERM", async () => {
    const token = `synapse-bound-${process.pid}-${Date.now()}`;
    const started = Date.now();
    const result = await runBounded(
      "bash",
      ["-c", `trap '' TERM; echo ${token}; sleep 60`],
      800,
    );
    const elapsed = Date.now() - started;
    assert.equal(result.timedOut, true);
    assert.ok(elapsed < 3000, `took ${elapsed}ms`);
    const listing = execFileSync("ps", ["-eo", "args"], { encoding: "utf8" });
    assert.equal(listing.includes(token), false);
  });
});
