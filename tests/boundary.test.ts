import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const FORBIDDEN_VENDOR_RE =
  /\b(claude|codex|pi|openclaw|gemini|feishu|cursor|opencode|hermes|antigravity)\b/i;

const PURE_KERNEL_FILES = [
  "kernel/types.ts",
  "kernel/mentions.ts",
  "kernel/decide.ts",
  "kernel/evolve.ts",
  "kernel/query.ts",
];

const FORBIDDEN_IO_RE =
  /(?:from\s+["']node:(?:fs|child_process|http|https|net)["']|\bDate\.now\s*\(|\bMath\.random\s*\()/;

function listTsFiles(dirRel: string): string[] {
  const dirAbs = path.join(ROOT, dirRel);
  return fs
    .readdirSync(dirAbs)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => path.join(dirRel, f));
}

describe("Architecture Boundary Guard", () => {
  it("package.json declares zero runtime dependencies", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
  });

  it("kernel/ and protocol/ contain zero vendor/product names", () => {
    const files = [...listTsFiles("kernel"), ...listTsFiles("protocol")];
    assert.ok(files.length >= 8, "expected kernel and protocol files to exist");

    for (const rel of files) {
      const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
      const match = FORBIDDEN_VENDOR_RE.exec(content);
      assert.equal(
        match,
        null,
        `Forbidden vendor reference '${match?.[0]}' found in ${rel}`,
      );
    }
  });

  it("pure kernel modules contain zero I/O, network, child_process, Date.now(), or Math.random()", () => {
    for (const rel of PURE_KERNEL_FILES) {
      const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
      const match = FORBIDDEN_IO_RE.exec(content);
      assert.equal(
        match,
        null,
        `Forbidden non-deterministic or I/O call '${match?.[0]}' found in pure kernel module ${rel}`,
      );
    }
  });

  it("worker/pull-worker.ts operates strictly over HTTP without EventSourcedStore coupling", () => {
    const content = fs.readFileSync(path.join(ROOT, "worker/pull-worker.ts"), "utf8");
    assert.equal(
      /\bEventSourcedStore\b|kernel\/store\.ts/.test(content),
      false,
      "worker/pull-worker.ts must not import kernel/store.ts or access EventSourcedStore directly",
    );
  });
});
