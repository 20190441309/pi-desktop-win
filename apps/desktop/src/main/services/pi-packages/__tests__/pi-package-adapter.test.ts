import { beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import { join } from "path";

vi.mock("child_process", () => ({
    execFile: vi.fn(),
}));

// mock fs 只为覆盖 existsSync 的托管 runtime 分支以及 updatePackage 的版本读取；其余保持真实。
vi.mock("fs", async (importOriginal) => {
    const actual = await importOriginal<typeof fs>();
    return {
        ...actual,
        existsSync: vi.fn(actual.existsSync),
        readFileSync: vi.fn(actual.readFileSync),
    };
});

import { execFile } from "child_process";
import { existsSync, readFileSync } from "fs";
import {
    clearPackageCatalogCacheForTest,
    fetchPackageCatalog,
    installPackage,
    parsePackageCatalog,
    parsePiList,
    removePackage,
    searchNpmPackages,
    searchPackages,
    updatePackage,
} from "../pi-package-adapter";
import { MANAGED_RUNTIME_ROOT } from "../../pi-session/managed-runtime";

const execFileMock = execFile as unknown as ReturnType<typeof vi.fn>;

beforeEach(async () => {
    clearPackageCatalogCacheForTest();
    vi.unstubAllGlobals();
    // 每个 test 前把 existsSync / readFileSync 恢复成真实实现，避免上一个 test 的 mock 泄漏
    const realFs = await vi.importActual<typeof fs>("fs");
    vi.mocked(existsSync).mockImplementation(realFs.existsSync);
    vi.mocked(readFileSync).mockImplementation(realFs.readFileSync);
    // 默认让 execFile 立即回调，避免 searchPackages -> listInstalledPackages -> execPi 挂起
    execFileMock.mockImplementation(
        (_cmd: string, _args: string[], _opts: unknown, cb: (err: null, stdout: string, stderr: string) => void) => {
            cb(null, "", "");
        },
    );
});

describe("parsePackageCatalog", () => {
    it("extracts package cards from pi.dev catalog html", () => {
        const html = `
          <a href="/packages/@jdiamond/pi-git" class="x" data-package-link="true" data-package-path="/packages/@jdiamond/pi-git">
            <strong>@jdiamond/pi-git</strong><span>Review-gated git tools.</span>
          </a>
          <a href="/packages/pi-web-access" class="x" data-package-link="true">
            <strong>pi-web-access</strong><span>Web access for Pi.</span>
          </a>
        `;
        const result = parsePackageCatalog(html);
        expect(result).toHaveLength(2);
        expect(result[0]).toMatchObject({
            name: "@jdiamond/pi-git",
            source: "npm:@jdiamond/pi-git",
            description: "Review-gated git tools.",
            installed: false,
        });
    });
});

describe("parsePiList", () => {
    it("returns empty when pi has no packages", () => {
        expect(parsePiList("No packages installed.\n")).toEqual([]);
    });

    it("extracts npm sources from mixed list output", () => {
        expect(parsePiList("Installed packages:\n- npm:@jdiamond/pi-git\n- npm:pi-web-access\n")).toEqual([
            { source: "npm:@jdiamond/pi-git", name: "@jdiamond/pi-git", enabled: true, scope: "global" },
            { source: "npm:pi-web-access", name: "pi-web-access", enabled: true, scope: "global" },
        ]);
    });
});

describe("fetchPackageCatalog", () => {
    it("caches the parsed catalog for repeated calls", async () => {
        const fetchMock = vi.fn(async () => ({
            ok: true,
            text: async () => `
              <a href="/packages/pi-web-access" data-package-link="true">
                <strong>pi-web-access</strong><span>Web access.</span>
              </a>
            `,
        }));
        vi.stubGlobal("fetch", fetchMock);

        await expect(fetchPackageCatalog()).resolves.toHaveLength(1);
        await expect(fetchPackageCatalog()).resolves.toHaveLength(1);

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("reports catalog HTTP failures", async () => {
        vi.stubGlobal("fetch", vi.fn(async () => ({
            ok: false,
            status: 503,
            text: async () => "",
        })));

        await expect(fetchPackageCatalog()).rejects.toThrow("HTTP 503");
    });
});

describe("pi package actions", () => {
    it("installs npm sources globally by default", async () => {
        (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(
            (_cmd: string, _args: string[], _opts: unknown, cb: (err: null, stdout: string, stderr: string) => void) => {
                cb(null, "ok", "");
            },
        );
        await expect(installPackage("pi-web-access")).resolves.toMatchObject({
            success: true,
            requiresRestart: true,
        });
        const [cmd, args] = (execFile as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1) ?? [];
        if (process.platform === "win32") {
            const commandText = `${cmd} ${args.join(" ")}`;
            expect(commandText).not.toContain(" pi install ");
            expect(commandText).toMatch(/(cli\.js|pi\.cmd)/);
            expect(commandText).toContain("install");
            expect(commandText).toContain("npm:pi-web-access");
        } else {
            expect(cmd).toBe("pi");
            expect(args).toEqual(["install", "npm:pi-web-access"]);
        }
    });

    it("removes and updates by source", async () => {
        const calls: string[] = [];
        (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(
            (_cmd: string, args: string[], _opts: unknown, cb: (err: null, stdout: string, stderr: string) => void) => {
                calls.push(args.join(" "));
                cb(null, "ok", "");
            },
        );
        await removePackage("npm:pi-web-access");
        await updatePackage("npm:pi-web-access");
        expect(calls[0]).toContain("remove");
        expect(calls[0]).toContain("npm:pi-web-access");
        expect(calls[1]).toContain("update");
        expect(calls[1]).toContain("npm:pi-web-access");
    });

    it("prefers managed runtime pi over global pi when installed", async () => {
        // 隔离本机环境：强制让托管 runtime 的 cli.js "存在"，验证 adapter 走托管分支
        const managedCli = join(
            MANAGED_RUNTIME_ROOT,
            "node_modules",
            "@earendil-works",
            "pi-coding-agent",
            "dist",
            "cli.js",
        );
        const realFs = await vi.importActual<typeof fs>("fs");
        vi.mocked(existsSync).mockImplementation((p) => {
            if (String(p) === managedCli) return true;
            return realFs.existsSync(p as fs.PathLike);
        });

        (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(
            (_cmd: string, _args: string[], _opts: unknown, cb: (err: null, stdout: string, stderr: string) => void) => {
                cb(null, "ok", "");
            },
        );

        await installPackage("pi-web-access");

        const [cmd, args] = (execFile as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1) ?? [];
        expect(cmd).toBe("node");
        expect(args[0]).toBe(managedCli);
        expect(args).toContain("install");
        expect(args).toContain("npm:pi-web-access");
    });
});

describe("searchNpmPackages", () => {
    it("returns Pi-related packages from the npm registry", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => ({
                ok: true,
                json: async () => ({
                    total: 2,
                    objects: [
                        {
                            package: {
                                name: "pi-multimodal-proxy",
                                version: "1.10.1",
                                description: "Multimodal proxy for Pi.",
                            },
                        },
                        {
                            package: {
                                name: "http-proxy-agent",
                                version: "9.1.0",
                                description: "An HTTP(s) proxy agent.",
                            },
                        },
                    ],
                }),
            })),
        );

        const results = await searchNpmPackages("pi-multimodal-proxy");
        // 不相关的 http-proxy-agent 必须被过滤掉
        expect(results).toHaveLength(1);
        expect(results[0]).toMatchObject({
            name: "pi-multimodal-proxy",
            source: "npm:pi-multimodal-proxy",
            url: "https://www.npmjs.com/package/pi-multimodal-proxy",
        });
    });

    it("returns empty for blank query without hitting the registry", async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        expect(await searchNpmPackages("   ")).toEqual([]);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("falls back to empty when the registry errors (does not throw)", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })),
        );
        expect(await searchNpmPackages("pi")).toEqual([]);
    });
});

describe("searchPackages", () => {
    it("merges curated catalog with npm results and dedupes by source", async () => {
        // catalog 返回 pi-web-access
        vi.stubGlobal(
            "fetch",
            vi.fn(async (url: string | URL) => {
                const u = String(url);
                if (u.includes("/packages")) {
                    return {
                        ok: true,
                        text: async () => `
                          <a href="/packages/pi-web-access" data-package-link="true">
                            <strong>pi-web-access</strong><span>Curated web access.</span>
                          </a>
                        `,
                    };
                }
                // npm registry search：返回 pi-web-access（已在 catalog）和 pi-multimodal-proxy（新增）
                return {
                    ok: true,
                    json: async () => ({
                        objects: [
                            { package: { name: "pi-web-access", version: "1.0.0", description: "npm web." } },
                            { package: { name: "pi-multimodal-proxy", version: "1.10.1", description: "Multimodal." } },
                        ],
                    }),
                };
            }),
        );

        const results = await searchPackages("pi");
        const sources = results.map((r) => r.source);
        expect(sources).toContain("npm:pi-web-access");
        expect(sources).toContain("npm:pi-multimodal-proxy");
        // dedupe：pi-web-access 只出现一次，且 npm 元数据（最新版本）胜出
        expect(results.filter((r) => r.source === "npm:pi-web-access")).toHaveLength(1);
        const web = results.find((r) => r.source === "npm:pi-web-access");
        expect(web?.description).toBe("npm web.");
    });

    it("finds packages only present in the npm registry (e.g. not in curated catalog)", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async (url: string | URL) => {
                const u = String(url);
                if (u.includes("/packages")) {
                    return { ok: true, text: async () => "" }; // 空目录
                }
                return {
                    ok: true,
                    json: async () => ({
                        objects: [
                            { package: { name: "pi-multimodal-proxy", version: "1.10.1", description: "Multimodal." } },
                        ],
                    }),
                };
            }),
        );

        const results = await searchPackages("multimodal");
        expect(results.map((r) => r.source)).toContain("npm:pi-multimodal-proxy");
    });
});

describe("updatePackage", () => {
    it("reports 'already up to date' when installed version is unchanged after update", async () => {
        // Pi CLI always prints "Updated <source>" even when nothing changed;
        // updatePackage must compare package.json versions before/after instead.
        let version = "1.10.1";
        vi.mocked(readFileSync).mockImplementation((p) => {
            if (String(p).endsWith("package.json")) return JSON.stringify({ name: "pi-web-access", version });
            return "";
        });
        (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(
            (_cmd: string, _args: string[], _opts: unknown, cb: (err: null, stdout: string, stderr: string) => void) => {
                cb(null, "Updated npm:pi-web-access", "");
            },
        );

        const result = await updatePackage("npm:pi-web-access");
        expect(result.success).toBe(true);
        expect(result.message).toContain("已是最新版本");
        expect(result.message).toContain("v1.10.1");
        expect(result.requiresRestart).toBe(false);
    });

    it("reports 'updated to latest' when version actually changes", async () => {
        let version = "1.0.0";
        vi.mocked(readFileSync).mockImplementation((p) => {
            if (String(p).endsWith("package.json")) return JSON.stringify({ name: "pi-web-access", version });
            return "";
        });
        (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(
            (_cmd: string, _args: string[], _opts: unknown, cb: (err: null, stdout: string, stderr: string) => void) => {
                version = "1.2.0"; // 模拟 update 后版本变化
                cb(null, "Updated npm:pi-web-access", "");
            },
        );

        const result = await updatePackage("npm:pi-web-access");
        expect(result.success).toBe(true);
        expect(result.message).toContain("已更新");
        expect(result.message).toContain("v1.2.0");
        expect(result.message).not.toContain("已是最新");
        expect(result.requiresRestart).toBe(true);
    });

    it("reports 'updated' when package.json cannot be read before update", async () => {
        // 包尚未安装（package.json 不存在）的兜底：无法对比版本，落到「已更新」分支
        vi.mocked(existsSync).mockImplementation(() => false);
        (execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(
            (_cmd: string, _args: string[], _opts: unknown, cb: (err: null, stdout: string, stderr: string) => void) => {
                cb(null, "Updated npm:pi-web-access", "");
            },
        );

        const result = await updatePackage("npm:pi-web-access");
        expect(result.success).toBe(true);
        expect(result.message).toContain("已更新");
        expect(result.requiresRestart).toBe(true);
    });
});
