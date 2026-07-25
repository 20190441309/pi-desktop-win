import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { afterEach, describe, expect, it } from "vitest";
import { loadPiSdk, resetPiSdkForTests, resolvePiSdkEntry } from "../sdk-runtime";

describe("sdk-runtime", () => {
  const roots: string[] = [];

  afterEach(() => {
    resetPiSdkForTests();
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 本机若装了托管 runtime（%LOCALAPPDATA%\PiDesktop\runtime\pi），会让"未找到"类断言失败。
  // 测试统一传一个不存在的 managedRoot，隔离本机环境。
  const NO_MANAGED_ROOT = join(tmpdir(), "pi-sdk-runtime-no-managed");

  function makeTree(depthLabel: string): { baseDir: string; entry: string } {
    const root = join(tmpdir(), `pi-sdk-runtime-${depthLabel}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    roots.push(root);
    // resolvePiSdkEntry walks up from baseDir with ../../../../, ../../../, ../../
    // Put baseDir at root/a/b/c so ../../../../ = root
    const baseDir = join(root, "a", "b", "c", "d");
    mkdirSync(baseDir, { recursive: true });
    const entry = join(
      root,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "index.js",
    );
    mkdirSync(join(entry, ".."), { recursive: true });
    writeFileSync(entry, "export const __piSdkTestMarker = true;\n", "utf8");
    return { baseDir, entry };
  }

  it("resolvePiSdkEntry finds the nearest existing package entry", () => {
    const { baseDir, entry } = makeTree("found");
    expect(resolvePiSdkEntry(baseDir, NO_MANAGED_ROOT)).toBe(entry);
  });

  it("resolvePiSdkEntry returns undefined when no candidate exists", () => {
    const root = join(tmpdir(), `pi-sdk-runtime-missing-${Date.now()}`);
    roots.push(root);
    const baseDir = join(root, "x", "y");
    mkdirSync(baseDir, { recursive: true });
    expect(resolvePiSdkEntry(baseDir, NO_MANAGED_ROOT)).toBeUndefined();
  });

  it("resolvePiSdkEntry prefers managed runtime over bundled node_modules", () => {
    const { baseDir } = makeTree("bundled");
    // 模拟托管 runtime 存在
    const managedRoot = join(tmpdir(), `pi-sdk-runtime-managed-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    roots.push(managedRoot);
    const managedEntry = join(
      managedRoot,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "index.js",
    );
    mkdirSync(join(managedEntry, ".."), { recursive: true });
    writeFileSync(managedEntry, "export const __piSdkTestMarker = true;\n", "utf8");
    expect(resolvePiSdkEntry(baseDir, managedRoot)).toBe(managedEntry);
  });

  it("loadPiSdk throws a clear error when the runtime entry is missing", async () => {
    const root = join(tmpdir(), `pi-sdk-runtime-throw-${Date.now()}`);
    roots.push(root);
    const baseDir = join(root, "x", "y");
    mkdirSync(baseDir, { recursive: true });
    await expect(loadPiSdk(baseDir, NO_MANAGED_ROOT)).rejects.toThrow(/Pi SDK runtime entry not found/);
  });

  it("loadPiSdk caches the resolved module until resetPiSdkForTests", async () => {
    const { baseDir } = makeTree("reuse");
    const firstMod = await loadPiSdk(baseDir, NO_MANAGED_ROOT);
    expect(firstMod).toBeTruthy();
    // Second resolve should return the same module instance (cached promise).
    const secondMod = await loadPiSdk(baseDir, NO_MANAGED_ROOT);
    expect(secondMod).toBe(firstMod);
    // reset clears the cache so a subsequent call can re-resolve
    resetPiSdkForTests();
    const thirdMod = await loadPiSdk(baseDir, NO_MANAGED_ROOT);
    expect(thirdMod).toBeTruthy();
  });
});
