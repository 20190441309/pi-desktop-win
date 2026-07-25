import { homedir } from "os";
import { join } from "path";

/**
 * Pi Desktop 托管 runtime 根目录。
 *
 * 桌面端"安装 / 更新 Pi"按钮会把 `@earendil-works/pi-coding-agent` 装到这里，
 * 与全局 npm 隔离。`pi-driver.ts` / `sdk-runtime.ts` / `pi-package-adapter.ts`
 * 三处必须共用同一常量，确保版本检测、会话运行、插件市场调用的 pi 命令
 * 指向同一份二进制。
 */
export const MANAGED_RUNTIME_ROOT = join(
    process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
    "PiDesktop",
    "runtime",
    "pi",
);
