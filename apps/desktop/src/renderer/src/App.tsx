// Pi Desktop v1.0 - 整合 App (M7) — MiniMax Code 风格 (1:1 还原目标 UI)
// 三栏布局: MiniMaxCodeLayout (左 220px MiniMaxCodeSidebar / 中 flex-1 ChatView / 右 280px TaskProgress)
// v1.0.4: 包了 I18nProvider 顶层, 顶部标题栏 / 状态栏 / 占位文案走 t()
// v1.1: 接入 MiniMaxCode 三栏 layout, 移除非必需的旧 UI hook(保留 modal 触发能力)
// v1.2: Modal/浮层用 createPortal 挂到 body(避免 layout overflow:hidden 裁剪)
// v1.0.12: chat panel 改用真 ChatView(已接通 usePiStream/useSessionStore/MessageBubble),
//          删 demo 任务 / 删 5 个假按钮 / 删 routeToSkillSearch; TaskProgressPanel 走空态
//          UI 一概不动,只把链路接通
// v1.0.16: 删 task-store(死代码) + CommandPalette 3 callback 真接通

import React, { Suspense, lazy, useEffect, useMemo, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ErrorBoundary } from "./components/common/ErrorBoundary";
import { MotionPanelLayer } from "./components/common/MotionPanelLayer";
// 2026-06-06 hotfix: 持久化失败顶部提示
import { PersistenceBanner } from "./components/PersistenceBanner/PersistenceBanner";
import { ToastContainer } from "./components/Toast/ToastContainer";
import { WorkspaceNoticeBanner, emitWorkspaceNotice } from "./components/WorkspaceNoticeBanner/WorkspaceNoticeBanner";
import { ChatView } from "./components/ChatView/ChatView";
import { PermissionRequestStack } from "./components/ChatView/PermissionRequestStack";
import type { RunView } from "./components/RunPanel/RunPanel";
import { TopTabBar } from "./components/TopTabBar/TopTabBar";
import { type WorkbenchView } from "./components/Workbench/WorkbenchPanel";
import {
    MiniMaxCodeLayout,
    MiniMaxCodeSidebar,
    WorkbenchRail,
} from "./components/MiniMaxCode";
import { useWorkspaceStore } from "./stores/workspace-store";
import { useSettingsStore } from "./stores/settings-store";
import { usePiStatusStore } from "./stores/pi-status-store";
import { useUpdaterStore } from "./stores/updater-store";
import { useApprovalStore } from "./stores/approval-store";
import { useSessionStore } from "./stores/session-store";
import { useAgentStore } from "./stores/agent-store";
import { isFirstLaunch } from "./utils/first-launch";
import { useShortcuts } from "./shortcuts";
import { I18nProvider } from "./i18n";
import { logger } from "./utils/logger";
import { useTaskProgress } from "./hooks/useTaskProgress";
import { ensurePermissionSubscriptions, usePermissionStore } from "./stores/permission-store";
import { ensurePlanSubscriptions } from "./stores/plan-store";
import { ensureQueueSubscription } from "./stores/queue-store";
import { useRuntimeFeatureStore } from "./stores/runtime-feature-store";
import type { TerminalCommandMode } from "./utils/terminal-command";
import { isIpcError, type DeferredEdit, type SettingsWindowTab } from "@shared";
import { applyTheme, watchSystemTheme, type Theme } from "./utils/theme";
import { addToast } from "./stores/toast-store";

// 次要面板 / 浮层按需加载，降低首屏 JS 解析成本
const CommandPalette = lazy(() =>
    import("./components/CommandPalette/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
const ShortcutsCheatsheet = lazy(() =>
    import("./components/ShortcutsCheatsheet/ShortcutsCheatsheet").then((m) => ({ default: m.ShortcutsCheatsheet })),
);
const SkillsPanel = lazy(() =>
    import("./components/SkillsPanel/SkillsPanel").then((m) => ({ default: m.SkillsPanel })),
);
const ApprovalPanel = lazy(() =>
    import("./components/ApprovalPanel/ApprovalPanel").then((m) => ({ default: m.ApprovalPanel })),
);
const Onboarding = lazy(() =>
    import("./components/Onboarding/Onboarding").then((m) => ({ default: m.Onboarding })),
);
const RunPanel = lazy(() =>
    import("./components/RunPanel/RunPanel").then((m) => ({ default: m.RunPanel })),
);
const SearchHistory = lazy(() =>
    import("./components/SearchHistory/SearchHistory").then((m) => ({ default: m.SearchHistory })),
);
const SessionCenter = lazy(() =>
    import("./components/SessionCenter/SessionCenter").then((m) => ({ default: m.SessionCenter })),
);

/** 远程 Pi 版本轮询间隔：本地状态走 checkStatus，远程更新不必高频 npm show */
const PI_REMOTE_STATUS_INTERVAL_MS = 5 * 60_000;

type MainPanel = "chat" | "run" | "skills" | "history";

/**
 * Canonical section identifiers for the center panel router.
 *
 * - "chat" / "run" / "workbench" / "extensions" map to center panels
 * - "new-task" renders ChatView in blank-slate mode (no current session)
 * - "history" renders the full SessionCenter management surface
 * - `session:<id>` is a transient navigation action — resolved to "chat" after
 *   switching the current session; never stored as activeSection.
 *
 * "settings" and "search" are intercepted by routeSection() and do not become
 * persistent center-panel sections.
 */
type SectionId = "chat" | "run" | "extensions" | "new-task" | "history";

/**
 * Input type for routeSection() — covers all values that can arrive from
 * TopTabBar, MiniMaxCodeSidebar, CommandPalette, slash commands, and
 * window events. Values NOT in SectionId are intercepted and handled
 * (open settings window, open palette, etc.) before reaching setActiveSection.
 */
type TerminalCommandTarget = { command: string; mode: TerminalCommandMode; nonce: number };
type PaletteCommandStatus = { message: string; tone: "success" | "error" };
type FileWorkspaceTarget = { path: string; mode?: "edit" | "diff"; nonce: number };

/** Validate that an unknown section string from a DOM event is a valid SectionId. */
function isValidSectionId(value: string): value is SectionId {
    switch (value) {
        case "chat": case "run":
            case "extensions": case "new-task": case "history":
            return true;
        default:
            return false;
    }
}

const LEFT_SIDEBAR_WIDTH_KEY = "pi-desktop-left-sidebar-width";
const DEFAULT_LEFT_SIDEBAR_WIDTH = 190;
const MIN_LEFT_SIDEBAR_WIDTH = 160;
const MAX_LEFT_SIDEBAR_WIDTH = 320;

const RIGHT_RAIL_WIDTH_KEY = "pi-desktop-right-rail-width";
const DEFAULT_RIGHT_RAIL_WIDTH = 480;
const MIN_RIGHT_RAIL_WIDTH = 360;
const MAX_RIGHT_RAIL_WIDTH = 800;

function clampLeftSidebarWidth(width: number): number {
    return Math.max(MIN_LEFT_SIDEBAR_WIDTH, Math.min(MAX_LEFT_SIDEBAR_WIDTH, Math.round(width)));
}

function readStoredLeftSidebarWidth(): number {
    if (typeof window === "undefined") return DEFAULT_LEFT_SIDEBAR_WIDTH;
    const raw = window.localStorage?.getItem(LEFT_SIDEBAR_WIDTH_KEY);
    const parsed = raw ? Number(raw) : DEFAULT_LEFT_SIDEBAR_WIDTH;
    return Number.isFinite(parsed) ? clampLeftSidebarWidth(parsed) : DEFAULT_LEFT_SIDEBAR_WIDTH;
}

function clampRightRailWidth(width: number): number {
    return Math.max(MIN_RIGHT_RAIL_WIDTH, Math.min(MAX_RIGHT_RAIL_WIDTH, Math.round(width)));
}

function readStoredRightRailWidth(): number {
    if (typeof window === "undefined") return DEFAULT_RIGHT_RAIL_WIDTH;
    const raw = window.localStorage?.getItem(RIGHT_RAIL_WIDTH_KEY);
    const parsed = raw ? Number(raw) : DEFAULT_RIGHT_RAIL_WIDTH;
    return Number.isFinite(parsed) ? clampRightRailWidth(parsed) : DEFAULT_RIGHT_RAIL_WIDTH;
}

function panelForSection(section: SectionId): MainPanel {
    switch (section) {
        case "run": return "run";
        case "extensions": return "skills";
        case "chat": return "chat";
        case "new-task": return "chat";
        case "history": return "history";
    }
}

function normalizeWorkspaceTarget(path: string, workspacePath?: string): string {
    const trimmed = path.trim().replace(/^["']|["']$/g, "");
    if (!workspacePath || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) {
        return trimmed;
    }
    return `${workspacePath.replace(/[\\/]+$/, "")}\\${trimmed.replace(/^[\\/]+/, "")}`;
}

function emitCommandPaletteStatus(status: PaletteCommandStatus): void {
    window.dispatchEvent(new CustomEvent("command-palette:status", { detail: status }));
}

function requestChatInputFocus(): void {
    window.setTimeout(() => {
        window.dispatchEvent(new CustomEvent("chat-input:focus"));
    }, 0);
}

async function selectWorkspaceForRoute(path: string): Promise<void> {
    if (!window.piAPI?.selectWorkspace) return;
    try {
        const result = await window.piAPI.selectWorkspace(path);
        if (isIpcError(result)) {
            emitWorkspaceNotice({ message: result.fallback, tone: "error" });
        }
    } catch (error) {
        emitWorkspaceNotice({
            message: error instanceof Error ? error.message : String(error),
            tone: "error",
        });
    }
}

function App(): React.ReactElement {
    return (
        <I18nProvider>
            <ErrorBoundary>
                <AppShell />
            </ErrorBoundary>
        </I18nProvider>
    );
}

function AppShell(): React.ReactElement {
    const { t } = useTranslation();
    const [activeSection, setActiveSection] = useState<SectionId>("chat");
    const [runView, setRunView] = useState<RunView>("tasks");
    const [paletteOpen, setPaletteOpen] = useState(false);
    const [showCheatsheet, setShowCheatsheet] = useState(false);
    const [showOnboarding, setShowOnboarding] = useState(false);
    const [showSearchHistory, setShowSearchHistory] = useState(false);
    const [leftCollapsed, setLeftCollapsed] = useState(false);
    const [leftSidebarWidth, setLeftSidebarWidthState] = useState(readStoredLeftSidebarWidth);
    const [rightRailWidth, setRightRailWidthState] = useState(readStoredRightRailWidth);
    const [terminalCommandTarget, setTerminalCommandTarget] = useState<TerminalCommandTarget | null>(null);
    const [fileWorkspaceTarget, setFileWorkspaceTarget] = useState<FileWorkspaceTarget | null>(null);
    const [searchTarget, setSearchTarget] = useState<{ sessionId: string; messageId: string } | null>(null);
    const currentSessionId = useSessionStore((s) => s.currentSessionId);
    const currentSession = useSessionStore((s) =>
        s.currentSessionId
            ? s.sessions.find((session) => session.id === s.currentSessionId) ?? null
            : null,
    );

    const { getCurrentWorkspace, workspaces } = useWorkspaceStore();
    const workspacesLoaded = useWorkspaceStore((state) => state.loaded);
    const workspaceError = useWorkspaceStore((state) => state.lastError);
    const clearWorkspaceError = useWorkspaceStore((state) => state.clearError);
    const { loadPiConfig, settings, rightRailCollapsed, rightRailActiveTab, sidebarGroupMode } = useSettingsStore();
    const { setSidebarGroupMode } = useSettingsStore();
    const {
        status,
        loading: piStatusLoading,
        checkStatus,
        refreshStatus,
        setupListeners: setupPiStatusListeners,
        cleanupListeners: cleanupPiStatusListeners,
    } = usePiStatusStore();
    const updaterState = useUpdaterStore((state) => state.state);
    const setupUpdaterListeners = useUpdaterStore((state) => state.setupListeners);
    const cleanupUpdaterListeners = useUpdaterStore((state) => state.cleanupListeners);
    const hydrateUpdaterState = useUpdaterStore((state) => state.hydrate);
    const refreshRuntimeFeatureState = useRuntimeFeatureStore((state) => state.refresh);
    const pendingApprovalCount = useApprovalStore(
        (s) => s.changes.filter((c) => c.status === "pending").length,
    );
    const agents = useAgentStore((s) => s.agents);
    const currentAgentId = useAgentStore((s) => s.currentAgentId);
    const messagesByAgent = useAgentStore((s) => s.messagesByAgent);
    const pendingPermissions = usePermissionStore((s) => s.pending);
    const currentWorkspace = getCurrentWorkspace();
    const rightRailManualPreferenceRef = useRef<"open" | "collapsed" | null>(null);
    const updaterSetupRef = useRef(setupUpdaterListeners);
    const updaterCleanupRef = useRef(cleanupUpdaterListeners);
    const updaterHydrateRef = useRef(hydrateUpdaterState);
    const routeSectionRef = useRef<(section: string) => void>(() => undefined);
    const lastUpdaterToastRef = useRef<string | null>(null);
    const activePanel = panelForSection(activeSection);
    const initializeSessions = useSessionStore((state) => state.init);
    const [visitedPanels, setVisitedPanels] = useState<ReadonlySet<MainPanel>>(() => new Set<MainPanel>(["chat"]));
    updaterSetupRef.current = setupUpdaterListeners;
    updaterCleanupRef.current = cleanupUpdaterListeners;
    updaterHydrateRef.current = hydrateUpdaterState;

    useEffect(() => {
        initializeSessions();
    }, [initializeSessions]);

    useEffect(() => {
        setVisitedPanels((current) => {
            if (current.has(activePanel)) return current;
            const next = new Set(current);
            next.add(activePanel);
            return next;
        });
    }, [activePanel]);

    const setLeftSidebarWidth = useCallback((width: number): void => {
        const next = clampLeftSidebarWidth(width);
        setLeftSidebarWidthState(next);
        try {
            window.localStorage?.setItem(LEFT_SIDEBAR_WIDTH_KEY, String(next));
        } catch {
            // Ignore unavailable localStorage in restricted renderer contexts.
        }
    }, []);
    const setRightRailWidth = useCallback((width: number): void => {
        const next = clampRightRailWidth(width);
        setRightRailWidthState(next);
        try {
            window.localStorage?.setItem(RIGHT_RAIL_WIDTH_KEY, String(next));
        } catch {
            // Ignore unavailable localStorage in restricted renderer contexts.
        }
    }, []);
    const handleToggleRightRail = useCallback((): void => {
        const nextCollapsed = !rightRailCollapsed;
        rightRailManualPreferenceRef.current = nextCollapsed ? "collapsed" : "open";
        useSettingsStore.setState({ rightRailCollapsed: nextCollapsed });
    }, [rightRailCollapsed]);

    const openWorkbenchInRail = useCallback((view: WorkbenchView): void => {
        useSettingsStore.setState({ rightRailCollapsed: false, rightRailActiveTab: view });
        rightRailManualPreferenceRef.current = "open";
        setActiveSection((prev) => (prev === "chat" || prev === "new-task" ? prev : "chat"));
    }, []);

    // settings-store: 注册 settings:changed / pi-config:changed 监听器 + 拉取初始 settings.
    // mount-only — init() idempotent, dispose() 卸载监听器 (HMR / StrictMode safe)
    useEffect(() => {
        useSettingsStore.getState().init();
        return () => useSettingsStore.getState().dispose();
    }, []);

    useEffect(() => {
        if (!workspaceError) return;
        emitWorkspaceNotice({ message: workspaceError, tone: "error" });
        clearWorkspaceError();
    }, [clearWorkspaceError, workspaceError]);

    useEffect(() => {
        updaterSetupRef.current();
        void updaterHydrateRef.current();
        return () => updaterCleanupRef.current();
    }, []);

    useEffect(() => {
        if (!updaterState) return;
        if (updaterState.phase === "available" && updaterState.latestVersion) {
            const signature = `available:${updaterState.latestVersion}`;
            if (lastUpdaterToastRef.current === signature) return;
            lastUpdaterToastRef.current = signature;
            addToast(t("app.updaterAvailable", { version: updaterState.latestVersion }), "info");
            return;
        }
        if (updaterState.phase === "downloaded" && updaterState.latestVersion) {
            const signature = `downloaded:${updaterState.latestVersion}`;
            if (lastUpdaterToastRef.current === signature) return;
            lastUpdaterToastRef.current = signature;
            addToast(t("app.updaterDownloaded", { version: updaterState.latestVersion }), "success");
        }
    }, [updaterState, t]);

    // Agent 延迟到用户真正发消息 / ChatView.handleSend 时再 create，避免首进卡顿。

    useEffect(() => {
        if (!currentWorkspace) return;
        // Read sessions from the store rather than the React-destructured
        // `sessions` array so this effect doesn't re-run on every session
        // mutation (the store already triggers re-renders elsewhere; this
        // effect only needs to react to workspace / currentSessionId changes).
        const sessionsFromStore = useSessionStore.getState().sessions;
        const selected = currentSessionId
            ? sessionsFromStore.find((session) => session.id === currentSessionId)
            : null;
        if (!selected && activeSection === "new-task") return;
        if (selected) {
            if (selected.workspaceId === currentWorkspace.id) return;
            const selectedWorkspace = workspaces.find((workspace) => workspace.id === selected.workspaceId);
            if (selectedWorkspace) {
                useWorkspaceStore.getState().setCurrentWorkspace(selectedWorkspace.id);
                void selectWorkspaceForRoute(selectedWorkspace.path);
                if (activeSection === "new-task") setActiveSection("chat");
                return;
            }
        }

        const nextSession = sessionsFromStore
            .filter((session) => session.workspaceId === currentWorkspace.id && !session.archived)
            .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
        // Use the store action rather than direct setState so persistence /
        // metadata side-effects stay in one place.
        useSessionStore.getState().setDefaultSession(nextSession?.id ?? null);
        if (activeSection === "chat" || activeSection === "new-task") {
            setActiveSection(nextSession ? "chat" : "new-task");
        }
    }, [activeSection, currentSessionId, currentWorkspace, workspaces]);

    useEffect(() => {
        ensurePermissionSubscriptions();
        ensurePlanSubscriptions();
        ensureQueueSubscription();
    }, []);

    useEffect(() => {
        void refreshRuntimeFeatureState();
    }, [refreshRuntimeFeatureState, settings.longHorizon]);

    // v2.0: 自动右栏 — 首条消息到达时展开, 之后由用户控制
    // (基于宽度的自动折叠/展开已移除: 工作台是用户主动操作目标, 自动折叠会打断工作流)
    const prevMessageCountRef = useRef(0);
    const currentWorkspaceAgent = useMemo(
        () => currentWorkspace
            ? agents.find((agent) => agent.workspaceId === currentWorkspace.id)
            : undefined,
        [agents, currentWorkspace],
    );
    const activeChatAgent = useMemo(() => {
        if (!currentWorkspace) return null;
        if (currentSessionId) {
            const sessionAgent = agents.find((agent) => agent.workspaceId === currentWorkspace.id && agent.sessionId === currentSessionId);
            if (sessionAgent) return sessionAgent;
        }
        const selectedAgent = currentAgentId
            ? agents.find((agent) => agent.id === currentAgentId && agent.workspaceId === currentWorkspace.id && !agent.sessionId)
            : undefined;
        return selectedAgent ?? agents.find((agent) => agent.workspaceId === currentWorkspace.id && !agent.sessionId) ?? null;
    }, [agents, currentAgentId, currentSessionId, currentWorkspace]);
    useEffect(() => {
        window.piAPI?.send?.("desktop-overlay:set-main-context", {
            chatSurfaceActive: activePanel === "chat",
            workspaceId: currentWorkspace?.id,
            agentId: activeChatAgent?.id ?? null,
        });
    }, [activeChatAgent?.id, activePanel, currentWorkspace?.id]);
    const hasPendingPermission = useMemo(
        () => pendingPermissions.some((request) => !currentWorkspace?.id || !request.workspaceId || request.workspaceId === currentWorkspace.id),
        [currentWorkspace?.id, pendingPermissions],
    );
    const currentAgentMessageCount = currentWorkspaceAgent
        ? messagesByAgent[currentWorkspaceAgent.id]?.length ?? 0
        : 0;
    useEffect(() => {
        const count = Math.max(currentSession?.messages?.length ?? 0, currentAgentMessageCount);
        const hadMessages = prevMessageCountRef.current > 0;
        prevMessageCountRef.current = count;
        if (count > 0 && !hadMessages) {
            if (rightRailManualPreferenceRef.current !== "collapsed") {
                useSettingsStore.setState({ rightRailCollapsed: false, rightRailActiveTab: "context" });
            }
        }
    }, [currentAgentMessageCount, currentSession?.messages?.length]);

    useEffect(() => {
        if (activeSection === "new-task" && currentSession) {
            setActiveSection("chat");
        }
    }, [activeSection, currentSession]);

    // v1.1: 暗色主题切换 — 同步 settings.theme 到 data-theme 属性
    useEffect(() => {
        const theme = (settings.theme as Theme) || "system";
        applyTheme(theme);

        if (theme === "system") {
            const unwatch = watchSystemTheme(() => {
                applyTheme("system");
            });
            return unwatch;
        }
        return;
    }, [settings.theme]);

    // v1.0.17: TaskProgressPanel 接通真数据
    const taskProgress = useTaskProgress();
    const piAgentStatus = piStatusLoading || !status
        ? "checking"
        : status.installed
            ? "online"
            : "offline";

    // 启动：先本地 detectSync（checkStatus），远程版本低频刷新；并监听主进程推送
    useEffect(() => {
        setupPiStatusListeners();
        void checkStatus();
        // 首次空闲后再查远程版本，避免与首屏抢主进程
        const remoteTimer = window.setTimeout(() => {
            void refreshStatus();
        }, 3_000);
        const id = window.setInterval(() => void refreshStatus(), PI_REMOTE_STATUS_INTERVAL_MS);
        return () => {
            window.clearTimeout(remoteTimer);
            window.clearInterval(id);
            cleanupPiStatusListeners();
        };
    }, [checkStatus, cleanupPiStatusListeners, refreshStatus, setupPiStatusListeners]);

    // mount-only: 把 store action 引用存到 ref, 避免 deps 数组污染
    const loadPiConfigRef = useRef(loadPiConfig);
    loadPiConfigRef.current = loadPiConfig;
    useEffect(() => {
        const refreshPiConfig = (): void => {
            void loadPiConfigRef.current();
        };

        refreshPiConfig();
        window.addEventListener("focus", refreshPiConfig);
        return () => window.removeEventListener("focus", refreshPiConfig);
    }, []);

    // 首启检测：fresh user 直接显示；非首启则等 workspace 初始恢复完成后再决定
    const showOnboardingRef = useRef(setShowOnboarding);
    showOnboardingRef.current = setShowOnboarding;
    useEffect(() => {
        if (isFirstLaunch()) {
            showOnboardingRef.current(true);
            return;
        }
        if (!workspacesLoaded) return;
        showOnboardingRef.current(!currentWorkspace && workspaces.length === 0);
    }, [workspacesLoaded, workspaces.length, currentWorkspace]);

    // v1.0.14: SkillsPanel 等子组件用 window event 触发切到 chat + 注入 prompt
    //   (绕开"通过 prop 链层层传递" — 简单解耦,跟已有 skills-panel:set-tab 事件一致风格)
    const [chatPrefill, setChatPrefill] = useState<string | null>(null);
    // v1.0.14: 审批面板的"关闭"开关 — 之前 onToggle={undefined} 是个死函数
    //   pendingApprovalCount > 0 时挂载, 用户点 X 调 onToggle 调 approvalStore 的 clearChanges
    //   让 store 变空 → pendingCount = 0 → portal 不再挂载
    const [approvalVisible, setApprovalVisible] = useState(false);
    const deferredApprovalRef = useRef<Map<string, DeferredEdit>>(new Map());
    useEffect(() => {
        // 当 pendingApprovalCount > 0 时自动显示
        if (pendingApprovalCount > 0) setApprovalVisible(true);
    }, [pendingApprovalCount]);
    const closeApproval = useCallback(() => {
        setApprovalVisible(false);
        useApprovalStore.getState().clearChanges();
    }, []);
    useEffect(() => {
        const onDeferred = window.piAPI?.onApprovalDeferred;
        const onReview = window.piAPI?.onApprovalReview;
        if (!onDeferred || !onReview) return;
        const deferredApprovals = deferredApprovalRef.current;

        const unsubDeferred = onDeferred((payload) => {
            deferredApprovals.set(payload.changeId, payload);
        });
        const unsubReview = onReview((payload) => {
            const deferred = deferredApprovals.get(payload.changeId);
            useApprovalStore.getState().addChange({
                toolCallId: payload.toolCallId,
                toolName: deferred?.op === "edit" ? "edit" : "write",
                filePath: payload.filePath,
                diff: payload.diff,
                newContent: payload.newContent,
            });
            deferredApprovals.delete(payload.changeId);
        });

        return () => {
            deferredApprovals.clear();
            if (typeof unsubDeferred === "function") unsubDeferred();
            if (typeof unsubReview === "function") unsubReview();
        };
    }, []);
    useEffect(() => {
        const onPrefill = (e: Event): void => {
            const detail = (e as CustomEvent<{ text: string }>).detail;
            setActiveSection("chat");
            setChatPrefill(detail?.text ?? "");
        };
        const onSwitchSection = (e: Event): void => {
            const detail = (e as CustomEvent<{ section: string }>).detail;
            if (detail?.section) {
                routeSectionRef.current(detail.section);
            }
        };
        const onRunTerminalCommand = (e: Event): void => {
            const detail = (e as CustomEvent<{ command?: string; mode?: TerminalCommandMode }>).detail;
            const command = detail?.command?.trim();
            if (!command) return;
            setTerminalCommandTarget({ command, mode: detail?.mode ?? "run", nonce: Date.now() });
            openWorkbenchInRail("terminal");
        };
        const onOpenFile = (e: Event): void => {
            const detail = (e as CustomEvent<{ path?: string; mode?: "edit" | "diff" }>).detail;
            const path = detail?.path?.trim();
            const workspacePath = useWorkspaceStore.getState().getCurrentWorkspace()?.path;
            if (!path || !workspacePath) return;
            setFileWorkspaceTarget({
                path: normalizeWorkspaceTarget(path, workspacePath),
                mode: detail?.mode,
                nonce: Date.now(),
            });
            openWorkbenchInRail("files");
        };
        const onOpenGitDiff = (e: Event): void => {
            const detail = (e as CustomEvent<{ file?: string }>).detail;
            const file = detail?.file?.trim();
            const workspacePath = useWorkspaceStore.getState().getCurrentWorkspace()?.path;
            if (!file || !workspacePath) return;
            setFileWorkspaceTarget({
                path: normalizeWorkspaceTarget(file, workspacePath),
                mode: "diff",
                nonce: Date.now(),
            });
            openWorkbenchInRail("git");
        };
        window.addEventListener("chatpanel:prefill", onPrefill);
        window.addEventListener("app:switch-section", onSwitchSection);
        window.addEventListener("terminal:run-command", onRunTerminalCommand);
        window.addEventListener("workspace:open-file", onOpenFile);
        window.addEventListener("workspace:open-git-diff", onOpenGitDiff);
        return () => {
            window.removeEventListener("chatpanel:prefill", onPrefill);
            window.removeEventListener("app:switch-section", onSwitchSection);
            window.removeEventListener("terminal:run-command", onRunTerminalCommand);
            window.removeEventListener("workspace:open-file", onOpenFile);
            window.removeEventListener("workspace:open-git-diff", onOpenGitDiff);
        };
    }, [openWorkbenchInRail]);

    // v1.0.16: CommandPalette 3 个 callback 真接通
    //  - onSelectFile: 用 chatpanel:prefill 事件把 @path 灌进 ChatInput(走 mention 格式)
    //  - onSelectHistory: 切到 chat + 切到该 session
    //  - onRunCommand: case 分发到主区路由 / openSettings / selectDirectory
    const handleSelectFile = useCallback((path: string) => {
        setActiveSection("chat");
        window.dispatchEvent(
            new CustomEvent("chatpanel:prefill", { detail: { text: `@${path} ` } }),
        );
    }, []);
    const handleSelectHistory = useCallback((sessionId: string, messageId?: string) => {
        setActiveSection("chat");
        useSessionStore.getState().setCurrentSession(sessionId);
        setSearchTarget(messageId ? { sessionId, messageId } : null);
    }, []);
    const routeSection = useCallback((section: string) => {
        if (section === "settings") {
            window.piAPI?.openSettingsWindow();
            return;
        }
        if (section === "tools" || section === "skills") {
            setActiveSection("extensions");
            return;
        }
        if (section === "tasks" || section === "memory") {
            setRunView(section);
            setActiveSection("run");
            return;
        }
        if (section === "files" || section === "git" || section === "terminal") {
            openWorkbenchInRail(section);
            return;
        }
        if (section === "search") {
            setPaletteOpen(true);
            return;
        }
        if (section === "history") {
            setActiveSection("history");
            return;
        }
        if (section === "new-task") {
            // 仅清空当前 session；Agent 在首条消息发送时由 ChatView 懒创建
            useSessionStore.setState({ currentSessionId: null });
            setActiveSection("new-task");
            requestChatInputFocus();
            return;
        }
        if (section.startsWith("session:")) {
            const sessionId = section.slice("session:".length);
            useSessionStore.getState().setCurrentSession(sessionId);
            const session = useSessionStore.getState().sessions.find((item) => item.id === sessionId);
            const workspace = session
                ? useWorkspaceStore.getState().workspaces.find((item) => item.id === session.workspaceId)
                : undefined;
            if (workspace) {
                useWorkspaceStore.getState().setCurrentWorkspace(workspace.id);
                void selectWorkspaceForRoute(workspace.path);
            }
            setActiveSection("chat");
            return;
        }
        if (isValidSectionId(section)) {
            setActiveSection(section);
        } else {
            logger.warn("[App] routeSection: unknown section, defaulting to chat:", section);
            setActiveSection("chat");
        }
    }, [openWorkbenchInRail]);
    routeSectionRef.current = routeSection;

    useEffect(() => {
        if (hasPendingPermission && activePanel !== "chat") {
            routeSectionRef.current("chat");
        }
    }, [activePanel, hasPendingPermission]);

    useEffect(() => {
        if (hasPendingPermission && activePanel === "chat") {
            requestChatInputFocus();
        }
    }, [activePanel, hasPendingPermission]);

    useEffect(() => {
        const onStreamStart = (): void => {
            if (activePanel !== "chat") {
                routeSectionRef.current("chat");
            }
        };
        window.addEventListener("pi:stream-start", onStreamStart);
        return () => window.removeEventListener("pi:stream-start", onStreamStart);
    }, [activePanel]);

    const handleRunCommand = useCallback((cmdId: string): boolean | void => {
        switch (cmdId) {
            case "new_chat":
                routeSection("new-task");
                return;
            case "open_skills":
                routeSection("extensions");
                return;
            case "open_files":
                if (!currentWorkspace) {
                    emitCommandPaletteStatus({ message: t("app.workspaceRequired"), tone: "error" });
                    return false;
                }
                setFileWorkspaceTarget(null);
                routeSection("files");
                return;
            case "open_git":
                if (!currentWorkspace) {
                    emitCommandPaletteStatus({ message: t("app.workspaceRequired"), tone: "error" });
                    return false;
                }
                routeSection("git");
                return;
            case "open_sessions":
                routeSection("history");
                return;
            case "open_settings":
                routeSection("settings");
                return;
            case "switch_workspace":
                void (async () => {
                    if (!window.piAPI?.selectDirectory) {
                        emitCommandPaletteStatus({ message: t("app.directoryPickerUnavailable"), tone: "error" });
                        return;
                    }
                    const path = await window.piAPI.selectDirectory();
                    if (isIpcError(path)) {
                        logger.error("[App] selectDirectory failed:", path.fallback);
                        emitCommandPaletteStatus({ message: path.fallback, tone: "error" });
                        return;
                    }
                    if (!path) return;
                    const name = path.split(/[\\/]/).pop() ?? path;
                    try {
                        const ws = await useWorkspaceStore.getState().createWorkspace(name, path);
                        if (!ws) {
                            const message = useWorkspaceStore.getState().lastError ?? t("app.createWorkspaceFailed");
                            logger.error("[App] createWorkspace failed:", message);
                            emitCommandPaletteStatus({ message, tone: "error" });
                            return;
                        }
                        const result = await window.piAPI.selectWorkspace?.(path);
                        if (isIpcError(result)) {
                            logger.error("[App] selectWorkspace failed:", result.fallback);
                            emitCommandPaletteStatus({ message: result.fallback, tone: "error" });
                            return;
                        }
                        emitCommandPaletteStatus({ message: t("app.workspaceSwitched", { name }), tone: "success" });
                    } catch (e) {
                        logger.error("[App] switch_workspace failed:", e);
                        emitCommandPaletteStatus({
                            message: e instanceof Error ? e.message : String(e),
                            tone: "error",
                        });
                    }
                })();
                return;
            case "toggle_terminal":
                if (!currentWorkspace) {
                    emitCommandPaletteStatus({ message: t("app.workspaceRequired"), tone: "error" });
                    return false;
                }
                routeSection("terminal");
                return;
            default:
                logger.warn("[App] unknown command palette cmd:", cmdId);
        }
    }, [currentWorkspace, routeSection, t]);

    useEffect(() => {
        const onOpenSettingsTab = (event: Event): void => {
            const detail = (event as CustomEvent<{ tab?: SettingsWindowTab }>).detail;
            void window.piAPI?.openSettingsWindow(detail?.tab);
        };
        const onOpenHotkeys = (): void => setShowCheatsheet(true);
        const onOpenSessions = (): void => routeSection("history");
        const onNewTask = (): void => routeSection("new-task");

        window.addEventListener("slash-command:open-settings-tab", onOpenSettingsTab);
        window.addEventListener("slash-command:open-hotkeys", onOpenHotkeys);
        window.addEventListener("slash-command:open-sessions", onOpenSessions);
        window.addEventListener("slash-command:new-task", onNewTask);
        return () => {
            window.removeEventListener("slash-command:open-settings-tab", onOpenSettingsTab);
            window.removeEventListener("slash-command:open-hotkeys", onOpenHotkeys);
            window.removeEventListener("slash-command:open-sessions", onOpenSessions);
            window.removeEventListener("slash-command:new-task", onNewTask);
        };
        }, [routeSection]);

    // 全局快捷键
    const shortcutHandlers = useMemo(
        () => ({
            "open-command-palette": () => setPaletteOpen((v) => !v),
            "toggle-terminal": () => routeSection("terminal"),
            "open-settings": () => window.piAPI?.openSettingsWindow(),
            "new-chat": () => {
                useSessionStore.setState({ currentSessionId: null });
                setActiveSection("new-task");
            },
            "show-shortcuts-question": () => setShowCheatsheet((v) => !v),
            "search-history": () => setShowSearchHistory((v) => !v),
            "close-overlay": () => {
                if (showSearchHistory) {
                    setShowSearchHistory(false);
                } else if (showCheatsheet) {
                    setShowCheatsheet(false);
                } else if (paletteOpen) {
                    setPaletteOpen(false);
                }
            },
        }),
        [paletteOpen, routeSection, showCheatsheet, showSearchHistory],
    );
    useShortcuts(shortcutHandlers);

    // 解析当前 section → 决定中间内容
    // v1.0.17: "settings" 通过 openSettingsWindow() 打开独立窗口，不再在主内容区占位
    const panelFallback = (name: string) => (error: Error, reset: () => void) => (
        <div className="flex items-center justify-center h-full bg-[#f5f5f5] p-4">
            <div className="bg-white rounded-xl p-6 max-w-sm shadow text-center">
                <div className="text-3xl mb-2">⚠️</div>
                <h2 className="text-sm font-semibold text-[#1a1a1a] mb-1">{t("app.panelLoadFailed", { name })}</h2>
                <p className="text-xs text-[#666] mb-3">{error.message}</p>
                <button
                    onClick={reset}
                    className="px-3 py-1.5 bg-[#1a1a1a] text-white rounded text-xs hover:bg-[#333] transition-colors"
                >
                    {t("common.retry")}
                </button>
            </div>
        </div>
    );
    const panelLoadingFallback = (
        <div className="flex min-h-0 flex-1 items-center justify-center text-xs text-[#888]">
            {t("common.loading", { defaultValue: "Loading…" })}
        </div>
    );

    // modal/浮层 portal 目标(SSR-safe)
    const portalTarget = typeof document !== "undefined" ? document.body : null;

    return (
        <>
            {/* 2026-06-06 hotfix: 持久化失败时, 顶部 banner 提示 */}
            <PersistenceBanner />
            <ToastContainer />
            {activePanel === "chat" ? (
                <PermissionRequestStack
                    workspaceId={currentWorkspace?.id}
                    agentId={activeChatAgent?.id ?? null}
                />
            ) : null}
            <WorkspaceNoticeBanner />
            <MiniMaxCodeLayout
                title="Pi Agent"
                topBarSlot={
                    <TopTabBar
                        activeTab={
                            activeSection === "new-task" || activeSection === "history"
                                ? "chat"
                                : activeSection
                        }
                        onTabChange={routeSection}
                        onOpenSettings={() => void window.piAPI?.openSettingsWindow()}
                    />
                }
                leftCollapsed={leftCollapsed}
                rightCollapsed={activePanel !== "chat" || rightRailCollapsed}
                leftWidth={leftSidebarWidth}
                rightWidth={rightRailWidth}
                rightFloatingOpen={false}
                rightFloatingTopOffset="54px"
                rightFloatingBottomOffset="calc(var(--pi-global-composer-height,103px) + 12px)"
                rightFloatingChrome={false}
                onCollapseLeft={() => setLeftCollapsed((v) => !v)}
                // 右栏仅对话面板有 WorkbenchRail；运行/扩展不传回调，避免浮钮成空操作
                onCollapseRight={activePanel === "chat" ? handleToggleRightRail : undefined}
                onLeftWidthChange={setLeftSidebarWidth}
                onRightWidthChange={activePanel === "chat" ? setRightRailWidth : undefined}
                leftSlot={
                    <MiniMaxCodeSidebar
                        currentSection={activeSection}
                        currentWorkspaceId={currentWorkspace?.id}
                        piAgentStatus={piAgentStatus}
                        onSectionChange={routeSection}
                        groupMode={sidebarGroupMode}
                        onGroupModeChange={setSidebarGroupMode}
                        onToggleCollapse={() => setLeftCollapsed((v) => !v)}
                    />
                }
                centerSlot={
                    <div className="pi-motion-panel-stack">
                        <MotionPanelLayer active={activePanel === "chat"} panelId="chat">
                            <ErrorBoundary fallback={panelFallback(t("app.panels.chat"))}>
                                <ChatView
                                    active={activePanel === "chat"}
                                    prefillText={chatPrefill}
                                    onPrefillConsumed={() => setChatPrefill(null)}
                                    focusMessageId={searchTarget?.sessionId === currentSessionId ? searchTarget.messageId : null}
                                    onFocusMessageHandled={() => setSearchTarget(null)}
                                    rightRailCollapsed={rightRailCollapsed}
                                    onToggleRightRail={handleToggleRightRail}
                                />
                            </ErrorBoundary>
                        </MotionPanelLayer>
                        {(activePanel === "skills" || visitedPanels.has("skills")) && (
                            <MotionPanelLayer
                                active={activePanel === "skills"}
                                panelId="skills"
                                enterOnMount={activePanel === "skills" && !visitedPanels.has("skills")}
                            >
                                <ErrorBoundary fallback={panelFallback(t("app.panels.skills"))}>
                                    {/* absolute inset-0：MotionPanelLayer 为 absolute 定位容器，强制扩展页铺满中栏，避免只占左半屏 */}
                                    <div className="absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-hidden">
                                        <Suspense fallback={panelLoadingFallback}>
                                            <SkillsPanel />
                                        </Suspense>
                                    </div>
                                </ErrorBoundary>
                            </MotionPanelLayer>
                        )}
                        {(activePanel === "run" || visitedPanels.has("run")) && (
                            <MotionPanelLayer
                                active={activePanel === "run"}
                                panelId="run"
                                enterOnMount={activePanel === "run" && !visitedPanels.has("run")}
                            >
                                <ErrorBoundary fallback={panelFallback(t("app.panels.run"))}>
                                    <Suspense fallback={panelLoadingFallback}>
                                        <RunPanel view={runView} onViewChange={setRunView} />
                                    </Suspense>
                                </ErrorBoundary>
                            </MotionPanelLayer>
                        )}
                        {(activePanel === "history" || visitedPanels.has("history")) && (
                            <MotionPanelLayer
                                active={activePanel === "history"}
                                panelId="history"
                                enterOnMount={activePanel === "history" && !visitedPanels.has("history")}
                            >
                                <ErrorBoundary fallback={panelFallback(t("app.panels.history"))}>
                                    <Suspense fallback={panelLoadingFallback}>
                                        <SessionCenter onOpenChat={() => setActiveSection("chat")} />
                                    </Suspense>
                                </ErrorBoundary>
                            </MotionPanelLayer>
                        )}
                    </div>
                }
                rightSlot={
                    activePanel === "chat" ? (
                        <WorkbenchRail
                            workspacePath={currentWorkspace?.path}
                            workspaceId={currentWorkspace?.id}
                            activeTab={rightRailActiveTab}
                            onTabChange={(tab) => useSettingsStore.setState({ rightRailActiveTab: tab })}
                            fileTarget={fileWorkspaceTarget}
                            terminalCommand={terminalCommandTarget}
                            tasks={taskProgress.tasks}
                        />
                    ) : null
                }
            />

            {/* Modal/浮层 全部用 createPortal 挂到 body,绕开 layout overflow:hidden */}
            {portalTarget &&
                createPortal(
                    <Suspense fallback={null}>
                        <CommandPalette
                            isOpen={paletteOpen}
                            onClose={() => setPaletteOpen(false)}
                            workspacePath={currentWorkspace?.path ?? ""}
                            workspaceId={currentWorkspace?.id}
                            onSelectFile={handleSelectFile}
                            onSelectHistory={handleSelectHistory}
                            onRunCommand={handleRunCommand}
                        />
                        <ShortcutsCheatsheet
                            isOpen={showCheatsheet}
                            onClose={() => setShowCheatsheet(false)}
                        />
                        <SearchHistory
                            isOpen={showSearchHistory}
                            onClose={() => setShowSearchHistory(false)}
                            onNavigate={(sessionId, messageId) => {
                                const session = useSessionStore.getState().sessions.find((item) => item.id === sessionId);
                                const workspace = session
                                    ? useWorkspaceStore.getState().workspaces.find((item) => item.id === session.workspaceId)
                                    : undefined;
                                setActiveSection("chat");
                                useSessionStore.getState().setCurrentSession(sessionId);
                                if (workspace) {
                                    useWorkspaceStore.getState().setCurrentWorkspace(workspace.id);
                                    void selectWorkspaceForRoute(workspace.path);
                                }
                                setSearchTarget({ sessionId, messageId });
                                setShowSearchHistory(false);
                            }}
                        />
                        {showOnboarding && (
                            <Onboarding onComplete={() => setShowOnboarding(false)} />
                        )}
                    </Suspense>,
                    portalTarget,
                )}

            {/* 审批浮窗(有点击行为时显示) — v1.0.14 关闭按钮真接 */}
            {approvalVisible &&
                pendingApprovalCount > 0 &&
                portalTarget &&
                createPortal(
                    <Suspense fallback={null}>
                        <ApprovalPanel isOpen onToggle={closeApproval} />
                    </Suspense>,
                    portalTarget,
                )}
        </>
    );
}

export default App;
