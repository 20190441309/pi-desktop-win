import { existsSync } from "fs";
import { join } from "path";
import { pathToFileURL } from "url";
import { MANAGED_RUNTIME_ROOT } from "./managed-runtime";

export type PiSdkModule = typeof import("@earendil-works/pi-coding-agent");

let sdkPromise: Promise<PiSdkModule> | null = null;

export function resolvePiSdkEntry(
    baseDir = __dirname,
    managedRoot: string = MANAGED_RUNTIME_ROOT,
): string | undefined {
    const candidates = [
        // 优先托管 runtime：让桌面端"更新 Pi"按钮真正生效，UI 显示版本与实际运行版本一致
        join(managedRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"),
        // 回退到项目/asar 内的 node_modules（dev 模式或托管 runtime 不存在时）
        join(baseDir, "../../../../node_modules/@earendil-works/pi-coding-agent/dist/index.js"),
        join(baseDir, "../../../node_modules/@earendil-works/pi-coding-agent/dist/index.js"),
        join(baseDir, "../../node_modules/@earendil-works/pi-coding-agent/dist/index.js"),
    ];
    return candidates.find((candidate) => existsSync(candidate));
}

export async function loadPiSdk(
    baseDir = __dirname,
    managedRoot: string = MANAGED_RUNTIME_ROOT,
): Promise<PiSdkModule> {
    if (!sdkPromise) {
        const entry = resolvePiSdkEntry(baseDir, managedRoot);
        if (!entry) {
            throw new Error("Pi SDK runtime entry not found under node_modules.");
        }
        sdkPromise = import(pathToFileURL(entry).href) as Promise<PiSdkModule>;
    }
    return sdkPromise;
}

export function resetPiSdkForTests(): void {
    sdkPromise = null;
}
