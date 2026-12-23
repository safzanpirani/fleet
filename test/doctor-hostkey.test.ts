import { expect, test } from "bun:test";
import { diskRows, classifySsh } from "../src/core.ts";
import type { FleetConfig, Host } from "../src/config.ts";

const box: Host = { name: "box", ssh: "box", os: "linux", hostKeyAlias: "box-linux" };
const plain: Host = { name: "plain", ssh: "plain", os: "linux" };
const unknown = "Host key verification failed.\n";
const changed = "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key for box has changed and you have requested strict checking.\nHost key verification failed.\n";

test("a key missing from known_hosts is not reported as a changed key", () => {
  const aliased = classifySsh(unknown, box);
  expect(aliased.reason).toBe("host key not known");
  expect(aliased.hints[0]).toContain("fleet hostkey box");
  expect(classifySsh(unknown, plain).hints[0]).toContain("run ssh plain once");
  expect(classifySsh(changed, box).reason).toBe("host-key mismatch");
});

test("fleet disk names the same reason", async () => {
  const cfg = { hosts: { plain } } as unknown as FleetConfig;
  const { failed } = await diskRows(cfg, "plain", {
    exec: async () => ({ host: "plain", ok: false, code: 255, stdout: "", stderr: unknown }),
  });
  expect(failed).toEqual([{ host: "plain", reason: "host key not known" }]);
});
