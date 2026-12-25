import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { spawnCommand } from "../src/claude-cli.ts";

test("refuses line breaks on a cmd.exe command line", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "roam-claude-cmd-"));
  const comspec = join(root, "cmd");
  await writeFile(comspec, "#!/bin/sh\nexit 7\n");
  await chmod(comspec, 0o755);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    const options = { env: { COMSPEC: comspec } };
    for (const unsafe of ["a\nwhoami", "a\rwhoami"]) {
      assert.throws(() => spawnCommand("claude.cmd", [unsafe], options), /line break/);
      assert.throws(() => spawnCommand(`${unsafe}.cmd`, [], options), /line break/);
    }
    assert.deepEqual((await once(spawnCommand("claude.cmd", ["--model", "a b"], options), "exit"))[0], 7);
  } finally {
    Object.defineProperty(process, "platform", platform);
    await rm(root, { recursive: true, force: true });
  }
});
