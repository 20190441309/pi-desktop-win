// 点击上下文圆环后的详情面板（参考 CodeBuddy 布局）
// 数据：AgentRuntimeState.context*；分类 breakdown SDK 未提供，仅展示总量 + 会话累计 + 压缩

import React, { useCallback, useState } from "react";
import { isIpcError } from "@shared";
import { useI18n } from "../../i18n";
import { Popover } from "../common/Popover";
import {
    ContextUsageRing,
    clampContextPercent,
    contextUsageTone,
    formatContextTokenCount,
} from "./ContextUsageRing";
import { addToast } from "../../stores/toast-store";
import { logger } from "../../utils/logger";

export interface ContextUsagePopoverProps {
    percent?: number | null;
    tokens?: number | null;
    window?: number | null;
    /** 会话累计 token（账单向，≠ 上下文占用） */
    sessionTotalTokens?: number | null;
    modelLabel?: string | null;
    compactionStatus?: "idle" | "running" | "completed" | "unsupported" | null;
    workspaceId?: string | null;
    agentId?: string | null;
    isStreaming?: boolean;
}

const TONE_BAR: Record<ReturnType<typeof contextUsageTone>, string> = {
    idle: "var(--mm-border, #d4d4d4)",
    default: "var(--mm-accent-blue, #5b6cff)",
    warning: "var(--color-warning, #d97706)",
    error: "var(--color-error, #dc2626)",
};

function CloseIcon(): React.JSX.Element {
    return (
        <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
        </svg>
    );
}

export function ContextUsagePopover({
    percent,
    tokens,
    window: contextWindow,
    sessionTotalTokens,
    modelLabel,
    compactionStatus,
    workspaceId,
    agentId,
    isStreaming = false,
}: ContextUsagePopoverProps): React.JSX.Element {
    const { t } = useI18n();
    const [compacting, setCompacting] = useState(false);

    const hasPercent = percent != null && Number.isFinite(percent);
    const clamped = hasPercent ? clampContextPercent(percent) : 0;
    const tone = contextUsageTone(hasPercent ? clamped : null);
    const barColor = TONE_BAR[tone];

    const usedLabel = tokens != null && Number.isFinite(tokens)
        ? formatContextTokenCount(tokens)
        : "—";
    const windowLabel = contextWindow != null && Number.isFinite(contextWindow)
        ? formatContextTokenCount(contextWindow)
        : "—";
    const percentText = hasPercent
        ? `${clamped.toFixed(1).replace(/\.0$/, "")}%`
        : "—";
    const sessionLabel = sessionTotalTokens != null && Number.isFinite(sessionTotalTokens)
        ? formatContextTokenCount(sessionTotalTokens)
        : "—";

    const isCompacting = compacting || compactionStatus === "running";
    const canCompact = Boolean(workspaceId) && !isStreaming && !isCompacting;

    const triggerAria = hasPercent
        ? t("chatView.contextUsage", {
            used: usedLabel,
            window: windowLabel,
            percent: clamped.toFixed(1).replace(/\.0$/, ""),
        })
        : t("chatView.contextUsageUnavailable");

    const handleCompact = useCallback(async (close: () => void) => {
        if (!workspaceId || !window.piAPI?.runBuiltinSlashCommand) {
            addToast(t("chatView.contextPanel.compactUnavailable"), "error");
            return;
        }
        setCompacting(true);
        try {
            const result = await window.piAPI.runBuiltinSlashCommand({
                workspaceId,
                ...(agentId ? { agentId } : {}),
                command: "compact",
                args: "",
            });
            if (isIpcError(result)) {
                addToast(result.fallback, "error");
                return;
            }
            if (result.tone === "error" && result.message) {
                addToast(result.message, "error");
                return;
            }
            addToast(result.message || t("chatView.contextPanel.compactTriggered"), "success");
            close();
        } catch (err) {
            logger.warn("[ContextUsagePopover] compact failed", err);
            addToast(t("chatView.contextPanel.compactFailed"), "error");
        } finally {
            setCompacting(false);
        }
    }, [agentId, t, workspaceId]);

    return (
        <Popover
            align="end"
            contentClassName="w-[280px] overflow-hidden rounded-[12px] border border-[var(--mm-border)] bg-[var(--mm-bg-popover)] p-0 py-0 shadow-[0_14px_36px_rgba(20,20,18,0.14),0_2px_8px_rgba(20,20,18,0.06)]"
            trigger={
                <button
                    type="button"
                    data-testid="context-usage-trigger"
                    className="inline-flex h-7 shrink-0 items-center rounded-[4px] px-0.5 hover:bg-[var(--mm-bg-hover)] focus-visible:outline-none"
                    aria-label={triggerAria}
                    aria-haspopup="dialog"
                >
                    <ContextUsageRing
                        percent={percent}
                        tokens={tokens}
                        window={contextWindow}
                        showNativeTitle={false}
                    />
                </button>
            }
        >
            {(close) => (
                <div
                    data-testid="context-usage-panel"
                    role="dialog"
                    aria-label={t("chatView.contextPanel.title")}
                    className="px-3.5 pb-3.5 pt-3"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                >
                    {/* 标题行 */}
                    <div className="mb-3 flex items-center justify-between gap-2">
                        <h3 className="text-[13px] font-semibold leading-none text-[var(--mm-text-primary)]">
                            {t("chatView.contextPanel.title")}
                        </h3>
                        <button
                            type="button"
                            onClick={close}
                            className="inline-flex h-6 w-6 items-center justify-center rounded-[4px] text-[var(--mm-text-tertiary)] hover:bg-[var(--mm-bg-hover)] hover:text-[var(--mm-text-primary)]"
                            aria-label={t("common.close")}
                        >
                            <CloseIcon />
                        </button>
                    </div>

                    {/* 主数字 + 进度条 */}
                    <div className="mb-3">
                        <div className="mb-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                            <span
                                data-testid="context-usage-panel-percent"
                                className="text-[22px] font-semibold tabular-nums leading-none tracking-tight text-[var(--mm-text-primary)]"
                            >
                                {percentText}
                            </span>
                            <span className="text-[12px] leading-none text-[var(--mm-text-secondary)]">
                                {hasPercent
                                    ? t("chatView.contextPanel.usedLine", {
                                        used: usedLabel,
                                        window: windowLabel,
                                    })
                                    : t("chatView.contextUsageUnavailable")}
                            </span>
                        </div>
                        <div
                            className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--mm-border)]"
                            role="progressbar"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={hasPercent ? Math.round(clamped) : undefined}
                            aria-label={t("chatView.contextPanel.title")}
                        >
                            <div
                                className="h-full rounded-full transition-[width] duration-300 ease-out"
                                style={{
                                    width: hasPercent ? `${clamped}%` : "0%",
                                    backgroundColor: barColor,
                                }}
                            />
                        </div>
                    </div>

                    {/* 明细行（SDK 无 system/tools 分类，展示可获得信息） */}
                    <ul className="mb-3 space-y-2 text-[12px]">
                        <li className="flex items-center justify-between gap-3">
                            <span className="inline-flex items-center gap-2 text-[var(--mm-text-secondary)]">
                                <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: barColor }} aria-hidden />
                                {t("chatView.contextPanel.rows.context")}
                            </span>
                            <span className="font-mono tabular-nums text-[var(--mm-text-primary)]">
                                {hasPercent ? percentText : "—"}
                            </span>
                        </li>
                        <li className="flex items-center justify-between gap-3">
                            <span className="inline-flex items-center gap-2 text-[var(--mm-text-secondary)]">
                                <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--mm-text-tertiary)]" aria-hidden />
                                {t("chatView.contextPanel.rows.sessionTotal")}
                            </span>
                            <span className="font-mono tabular-nums text-[var(--mm-text-primary)]">
                                {sessionLabel}
                            </span>
                        </li>
                        {modelLabel ? (
                            <li className="flex items-center justify-between gap-3">
                                <span className="inline-flex items-center gap-2 text-[var(--mm-text-secondary)]">
                                    <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--mm-accent-blue)]" aria-hidden />
                                    {t("chatView.contextPanel.rows.model")}
                                </span>
                                <span className="max-w-[140px] truncate text-right text-[var(--mm-text-primary)]" title={modelLabel}>
                                    {modelLabel}
                                </span>
                            </li>
                        ) : null}
                    </ul>

                    <p className="mb-3 text-[11px] leading-snug text-[var(--mm-text-tertiary)]">
                        {t("chatView.contextPanel.footnote")}
                    </p>

                    {/* 压缩当前会话 */}
                    <button
                        type="button"
                        data-testid="context-usage-compact"
                        disabled={!canCompact}
                        onClick={() => void handleCompact(close)}
                        className="flex h-9 w-full items-center justify-center rounded-[8px] border border-[var(--mm-border)] bg-[var(--mm-bg-control,var(--mm-bg-sidebar))] text-[13px] font-medium text-[var(--mm-text-primary)] transition-colors hover:bg-[var(--mm-bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                    >
                        {isCompacting
                            ? t("chatView.contextPanel.compacting")
                            : t("chatView.contextPanel.compact")}
                    </button>
                </div>
            )}
        </Popover>
    );
}
