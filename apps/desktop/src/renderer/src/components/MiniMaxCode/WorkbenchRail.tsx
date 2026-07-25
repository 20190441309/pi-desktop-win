import React, { lazy, Suspense } from "react";
import type { TerminalCommandMode } from "../../utils/terminal-command";
import { useI18n } from "../../i18n";
import { RightRail } from "./RightRail";
import { GitPanel } from "../GitPanel/GitPanel";
import type { WorkbenchView } from "../Workbench/WorkbenchPanel";
import type { TaskProgressItem } from "./TaskProgressPanel";

const FileWorkspace = lazy(() =>
    import("../FileWorkspace/FileWorkspace").then((module) => ({ default: module.FileWorkspace })),
);
const TerminalPanel = lazy(() =>
    import("../Terminal/TerminalPanel").then((module) => ({ default: module.TerminalPanel })),
);

export type WorkbenchRailTab = "context" | WorkbenchView;

interface WorkbenchRailProps {
    workspacePath?: string;
    workspaceId?: string;
    activeTab: WorkbenchRailTab;
    onTabChange: (tab: WorkbenchRailTab) => void;
    fileTarget?: { path: string; mode?: "edit" | "diff"; nonce: number } | null;
    terminalCommand?: { command: string; mode?: TerminalCommandMode; nonce: number } | null;
    tasks?: TaskProgressItem[];
}

const RAIL_TABS: Array<{ id: WorkbenchRailTab; labelKey: string }> = [
    { id: "context", labelKey: "workbenchRail.tabs.context" },
    { id: "files", labelKey: "workbenchPanel.tabs.files" },
    { id: "git", labelKey: "workbenchPanel.tabs.git" },
    { id: "terminal", labelKey: "workbenchPanel.tabs.terminal" },
];

export function WorkbenchRail({
    workspacePath,
    workspaceId,
    activeTab,
    onTabChange,
    fileTarget,
    terminalCommand,
    tasks,
}: WorkbenchRailProps): React.JSX.Element {
    const { t } = useI18n();
    const hasWorkspace = Boolean(workspacePath && workspaceId);
    const terminalIsOpen = hasWorkspace && activeTab === "terminal";

    return (
        <section className="flex h-full min-h-0 flex-col overflow-hidden bg-[var(--mm-bg-body)]">
            <div
                role="tablist"
                aria-label={t("workbenchRail.tabs.ariaLabel")}
                className="flex h-10 shrink-0 items-center gap-4 overflow-x-auto border-b border-[var(--mm-border)] px-4"
            >
                {RAIL_TABS.map((tab) => {
                    const active = activeTab === tab.id;
                    return (
                        <button
                            key={tab.id}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            onClick={() => onTabChange(tab.id)}
                            className={`relative h-full shrink-0 whitespace-nowrap text-xs transition-colors duration-150 ease-out ${
                                active
                                    ? "text-[var(--mm-text-primary)]"
                                    : "text-[var(--mm-text-tertiary)] hover:text-[var(--mm-text-primary)]"
                            }`}
                        >
                            {t(tab.labelKey)}
                            {active ? (
                                <span className="absolute inset-x-0 bottom-0 h-px bg-[var(--mm-accent-blue)]" />
                            ) : null}
                        </button>
                    );
                })}
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
                {activeTab === "context" ? (
                    <RightRail
                        workspacePath={workspacePath}
                        workspaceId={workspaceId}
                        tasks={tasks}
                        embedded
                    />
                ) : !hasWorkspace ? (
                    <div className="flex h-full items-center justify-center px-4 text-center text-xs text-[var(--mm-text-secondary)]">
                        {t("workbenchPanel.workspaceRequired")}
                    </div>
                ) : activeTab === "files" ? (
                    <Suspense
                        fallback={
                            <div className="p-4 text-xs text-[var(--mm-text-secondary)]">
                                {t("workbenchPanel.loading.files")}
                            </div>
                        }
                    >
                        <FileWorkspace
                            workspacePath={workspacePath as string}
                            workspaceId={workspaceId}
                            initialTarget={fileTarget}
                            compact
                        />
                    </Suspense>
                ) : activeTab === "git" ? (
                    <GitPanel workspacePath={workspacePath as string} compact />
                ) : (
                    <Suspense
                        fallback={
                            <div className="p-4 text-xs text-[var(--mm-text-secondary)]">
                                {t("workbenchPanel.loading.terminal")}
                            </div>
                        }
                    >
                        <TerminalPanel
                            isOpen={terminalIsOpen}
                            displayMode="embedded"
                            workspacePath={workspacePath}
                            initialCommand={terminalCommand}
                            onClose={() => onTabChange("context")}
                        />
                    </Suspense>
                )}
            </div>
        </section>
    );
}
