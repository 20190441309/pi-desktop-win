import { execFile } from "child_process";
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import type { InstalledPiPackage, PiPackageActionResult, PiPackageInfo } from "@shared";
import { MANAGED_RUNTIME_ROOT } from "../pi-session/managed-runtime";

const CATALOG_URL = "https://pi.dev/packages";
const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

let catalogCache: { fetchedAt: number; packages: PiPackageInfo[] } | null = null;

function windowsNpmBinPath(): string {
    return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "npm");
}

/** Detect the real npm global prefix (may differ from APPDATA/npm). */
function npmGlobalPrefix(): string | null {
    // Check env vars first (fast, no child process)
    const envPrefix = process.env.NPM_CONFIG_PREFIX ?? process.env.NPM_CONFIG_GLOBALPREFIX;
    if (envPrefix) return envPrefix;
    // Try reading npmrc prefix key
    try {
        const npmrc = join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "npm", "etc", "npmrc");
        if (existsSync(npmrc)) {
            const content = readFileSync(npmrc, "utf-8");
            const match = content.match(/^prefix\s*=\s*(.+)$/im);
            if (match?.[1]) return match[1].trim();
        }
    } catch { /* ignore */ }
    return null;
}

function piEnv(): NodeJS.ProcessEnv {
    const envPath = process.env.PATH ?? process.env.Path ?? "";
    const windowsNpmBin = windowsNpmBinPath();
    return {
        ...process.env,
        PATH:
            process.platform === "win32" && !envPath.toLowerCase().split(";").includes(windowsNpmBin.toLowerCase())
                ? `${windowsNpmBin};${envPath}`
                : envPath,
        PYTHONIOENCODING: "utf-8",
        PYTHONUTF8: "1",
        LC_ALL: process.platform === "win32" ? process.env.LC_ALL : "C.UTF-8",
    };
}

function resolvePiInvocation(args: string[]): { command: string; args: string[] } {
    // 0. 优先托管 runtime：与 pi-driver / sdk-runtime 对齐，保证插件市场用的 pi 版本
    //    和桌面端实际运行 / UI 显示的版本一致，避免插件按错版本 API 安装。
    const managedCli = join(MANAGED_RUNTIME_ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
    if (existsSync(managedCli)) {
        return { command: "node", args: [managedCli, ...args] };
    }
    if (process.platform === "win32") {
        const managedCmd = join(MANAGED_RUNTIME_ROOT, "node_modules", ".bin", "pi.cmd");
        if (existsSync(managedCmd)) {
            return { command: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/c", managedCmd, ...args] };
        }
    }

    if (process.platform !== "win32") return { command: "pi", args };

    // Build candidate npm bin directories to search for pi CLI
    const candidates = [windowsNpmBinPath()];
    const prefix = npmGlobalPrefix();
    if (prefix && !candidates.includes(prefix)) candidates.push(prefix);
    // Also try ~/npm-global (common non-default prefix)
    const homeNpm = join(homedir(), "npm-global");
    if (!candidates.includes(homeNpm)) candidates.push(homeNpm);

    for (const bin of candidates) {
        const cliJs = join(bin, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
        if (existsSync(cliJs)) {
            return { command: "node", args: [cliJs, ...args] };
        }
    }
    for (const bin of candidates) {
        const npmShim = join(bin, "pi.cmd");
        if (existsSync(npmShim)) {
            return {
                command: process.env.ComSpec ?? "cmd.exe",
                args: ["/d", "/c", npmShim, ...args],
            };
        }
    }

    // Fallback: hope pi.cmd is in PATH
    return {
        command: process.env.ComSpec ?? "cmd.exe",
        args: ["/d", "/c", "pi.cmd", ...args],
    };
}

function execPi(args: string[], timeout = 60_000): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const env = piEnv();
        const invocation = resolvePiInvocation(args);
        execFile(invocation.command, invocation.args, {
            env,
            timeout,
            windowsHide: true,
        }, (error, stdout, stderr) => {
            if (error) {
                reject(new Error(`${error.message}${stderr ? `\n${stderr}` : ""}`));
                return;
            }
            resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        });
    });
}

function decodeHtml(value: string): string {
    return value
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&#x27;/g, "'");
}

function stripTags(value: string): string {
    return decodeHtml(value.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

export function parsePackageCatalog(html: string): PiPackageInfo[] {
    const byName = new Map<string, PiPackageInfo>();
    const cardPattern =
        /<a href="\/packages\/([^"]+)"[^>]*data-package-link="true"[^>]*>([\s\S]*?)<\/a>/g;
    for (const match of html.matchAll(cardPattern)) {
        const path = decodeHtml(match[1]);
        const body = match[2];
        const title = body.match(/<strong>([\s\S]*?)<\/strong>/)?.[1];
        const description = body.match(/<span>([\s\S]*?)<\/span>/)?.[1] ?? "";
        const name = stripTags(title ?? path);
        if (!name) continue;
        byName.set(name, {
            name,
            source: `npm:${name}`,
            description: stripTags(description),
            url: `${CATALOG_URL}/${path}`,
            installed: false,
        });
    }
    return [...byName.values()];
}

export function clearPackageCatalogCacheForTest(): void {
    catalogCache = null;
}

export function parsePiList(stdout: string): InstalledPiPackage[] {
    if (!stdout.trim() || /no packages installed/i.test(stdout)) return [];
    const sources = new Set<string>();
    for (const match of stdout.matchAll(/(?:npm|git|https?|ssh|file):[^\s,]+/g)) {
        sources.add(match[0].replace(/[.)\]]+$/, ""));
    }
    if (sources.size === 0) {
        for (const line of stdout.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || /^packages?:?$/i.test(trimmed)) continue;
            if (/installed/i.test(trimmed) && !trimmed.includes(":")) continue;
            sources.add(trimmed.split(/\s+/)[0]);
        }
    }
    return [...sources].map((source) => ({
        source,
        name: source.replace(/^npm:/, ""),
        enabled: true,
        scope: "global" as const,
    }));
}

function readConfiguredPackageSources(): string[] {
    const settingsPath = join(homedir(), ".pi", "agent", "settings.json");
    if (!existsSync(settingsPath)) return [];
    try {
        const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
        const found = new Set<string>();
        const visit = (value: unknown): void => {
            if (typeof value === "string" && /^(npm|git|https?|ssh|file):/.test(value)) {
                found.add(value);
                return;
            }
            if (Array.isArray(value)) value.forEach(visit);
            if (value && typeof value === "object") Object.values(value).forEach(visit);
        };
        visit(settings);
        return [...found];
    } catch {
        return [];
    }
}

export async function fetchPackageCatalog(): Promise<PiPackageInfo[]> {
    if (catalogCache && Date.now() - catalogCache.fetchedAt < CATALOG_CACHE_TTL_MS) {
        return catalogCache.packages;
    }
    const res = await fetch(CATALOG_URL);
    if (!res.ok) {
        throw new Error(`pi.dev package catalog returned HTTP ${res.status}`);
    }
    const packages = parsePackageCatalog(await res.text());
    catalogCache = { fetchedAt: Date.now(), packages };
    return packages;
}

export async function listInstalledPackages(): Promise<InstalledPiPackage[]> {
    const listed = parsePiList((await execPi(["list"], 30_000)).stdout);
    const bySource = new Map(listed.map((item) => [item.source, item]));
    for (const source of readConfiguredPackageSources()) {
        if (!bySource.has(source)) {
            bySource.set(source, {
                source,
                name: source.replace(/^npm:/, ""),
                enabled: true,
                scope: "global",
            });
        }
    }
    return [...bySource.values()];
}

/**
 * Search the full npm registry (not just the curated pi.dev catalog) so that
 * packages like `pi-multimodal-proxy` — which are published to npm but omitted
 * from the curated catalog page — remain discoverable from the desktop app.
 *
 * Only Pi-related packages are kept: the package name must start with `pi-`
 * (or `@scope/pi-`). This filters out unrelated hits such as `http-proxy-agent`
 * that npm's full-text search still returns for a `pi` query.
 */
export async function searchNpmPackages(query: string, size = 25): Promise<PiPackageInfo[]> {
    const q = query.trim();
    if (!q) return [];
    const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(q)}&size=${size}`;
    let data: NpmSearchResponse;
    try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`npm registry search returned HTTP ${res.status}`);
        data = (await res.json()) as NpmSearchResponse;
    } catch (err) {
        // Registry search is a best-effort supplement; never break catalog search.
        console.warn("[pi-package-adapter] npm registry search failed:", err);
        return [];
    }
    const piPackageRe = /(?:^|\/)pi[\-@]/i;
    const results: PiPackageInfo[] = [];
    for (const entry of data.objects ?? []) {
        const pkg = entry.package;
        if (!pkg?.name) continue;
        if (!piPackageRe.test(pkg.name)) continue;
        results.push({
            name: pkg.name,
            source: `npm:${pkg.name}`,
            description: pkg.description ?? "",
            url: `https://www.npmjs.com/package/${pkg.name}`,
            installed: false,
        });
    }
    return results;
}

export async function searchPackages(query: string): Promise<PiPackageInfo[]> {
    const installed = new Set((await listInstalledPackages()).map((item) => item.source));
    const q = query.trim().toLowerCase();

    const catalog = await fetchPackageCatalog().catch(() => [] as PiPackageInfo[]);
    const npmResults = await searchNpmPackages(query);

    // Merge catalog + npm results, deduplicating by source (npm result wins on
    // metadata since it carries the latest version/description from the registry).
    const bySource = new Map<string, PiPackageInfo>();
    for (const pkg of catalog) {
        if (!bySource.has(pkg.source)) bySource.set(pkg.source, pkg);
    }
    for (const pkg of npmResults) {
        bySource.set(pkg.source, pkg);
    }

    return [...bySource.values()]
        .map((pkg) => ({ ...pkg, installed: installed.has(pkg.source) }))
        .filter((pkg) => {
            if (!q) return true;
            return `${pkg.name} ${pkg.description} ${pkg.source}`.toLowerCase().includes(q);
        })
        .slice(0, 80);
}

interface NpmSearchResponse {
    total?: number;
    objects?: Array<{ package: { name: string; version?: string; description?: string } }>;
}

export async function installPackage(source: string): Promise<PiPackageActionResult> {
    const normalized = source.includes(":") ? source : `npm:${source}`;
    await execPi(["install", normalized], 120_000);
    return {
        success: true,
        message: `已安装 ${normalized}`,
        requiresRestart: true,
    };
}

export async function removePackage(source: string): Promise<PiPackageActionResult> {
    await execPi(["remove", source], 60_000);
    return {
        success: true,
        message: `已卸载 ${source}`,
        requiresRestart: true,
    };
}

/** Read the installed version of a Pi npm package from its package.json, or null if not installed. */
function readInstalledVersion(name: string): string | null {
    const pkgJson = join(homedir(), ".pi", "agent", "npm", "node_modules", name, "package.json");
    if (!existsSync(pkgJson)) return null;
    try {
        const pkg = JSON.parse(readFileSync(pkgJson, "utf-8")) as { version?: string };
        return pkg.version ?? null;
    } catch {
        return null;
    }
}

export async function updatePackage(source: string): Promise<PiPackageActionResult> {
    const name = source.replace(/^npm:/, "");
    const before = readInstalledVersion(name);
    await execPi(["update", source], 120_000);
    const after = readInstalledVersion(name);

    // Pi CLI always prints "Updated <source>" even when nothing changed, so we
    // compare the installed package.json version before/after to distinguish a
    // real update from an already-up-to-date package.
    if (before && after && before === after) {
        return {
            success: true,
            message: `${name} 已是最新版本${after ? ` (v${after})` : ""}`,
            requiresRestart: false,
        };
    }
    return {
        success: true,
        message: `已更新 ${name}${after ? ` 到 v${after}` : " 到最新版本"}`,
        requiresRestart: true,
    };
}
