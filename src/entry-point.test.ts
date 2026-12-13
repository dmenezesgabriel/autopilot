import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isEntryPoint } from "./entry-point.ts";

describe("isEntryPoint", () => {
  it("is true for the script node was started with", () => {
    const [, script] = process.argv;

    assert.equal(isEntryPoint(pathToFileURL(script ?? "").href), true);
  });

  it("is false for any other module or missing argv[1]", () => {
    // node --test starts each test file as its own script, so this file's URL is the entry point.
    const sibling = new URL("./entry-point.ts", import.meta.url).href;

    assert.equal(isEntryPoint(sibling), false);
    assert.equal(isEntryPoint(sibling, undefined), false);
    assert.equal(isEntryPoint(sibling, ""), false);
  });

  // `npm install -g .` symlinks node_modules/autopilot -> checkout: argv[1] holds the symlink path
  // while Node resolves import.meta.url to the realpath, which previously made systemd ExecStart exit 0 silently.
  it("is true when argv[1] reaches the module through a symlink or relative path", () => {
    const dir = mkdtempSync(join(tmpdir(), "entry-point-"));
    try {
      const target = join(dir, "real-cli.js");
      const link = join(dir, "linked-cli.js");
      writeFileSync(target, "");
      symlinkSync(target, link);

      assert.equal(isEntryPoint(pathToFileURL(target).href, link), true);
      assert.equal(isEntryPoint(pathToFileURL(link).href, target), true);
      assert.equal(isEntryPoint(pathToFileURL(target).href, relative(process.cwd(), target)), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
