// 上下文窗口占用圆环（非会话累计 Token）
// 数据来自 AgentRuntimeState.contextPercent / contextTokens / contextWindow

import React, { useMemo } from "react";
import { useI18n } from "../../i18n";

export interface ContextUsageRingProps {
    /** 0–100；null/undefined 表示暂无数据 */
    percent?: number | null;
    tokens?: number | null;
    window?: number | null;
    /** 外径像素，默认 18 */
    size?: number;
    className?: string;
    /**
     * 是否使用原生 title tooltip。
     * 被 Popover 包裹时设为 false，避免与详情面板重复提示。
     */
    showNativeTitle?: boolean;
}

function cleanCompactValue(value: number): string {
    return value.toFixed(1).replace(/\.0$/, "");
}

/** 与 ChatView Token 摘要一致的紧凑数字格式 */
export function formatContextTokenCount(num: number): string {
    if (num <= 0) return "0";
    if (num < 1_000) return num.toLocaleString();
    if (num < 1_000_000) return `${cleanCompactValue(num / 1_000)}K`;
    return `${cleanCompactValue(num / 1_000_000)}M`;
}

export function clampContextPercent(percent: number): number {
    if (!Number.isFinite(percent)) return 0;
    return Math.max(0, Math.min(100, percent));
}

/** 阈值色：<60 默认 / 60–84 warning / ≥85 error */
export function contextUsageTone(percent: number | null | undefined): "idle" | "default" | "warning" | "error" {
    if (percent == null || !Number.isFinite(percent)) return "idle";
    if (percent >= 85) return "error";
    if (percent >= 60) return "warning";
    return "default";
}

const TONE_STROKE: Record<ReturnType<typeof contextUsageTone>, string> = {
    idle: "var(--mm-border, #d4d4d4)",
    default: "var(--mm-text-secondary, #737373)",
    warning: "var(--color-warning, #d97706)",
    error: "var(--color-error, #dc2626)",
};

export function ContextUsageRing({
    percent,
    tokens,
    window: contextWindow,
    size = 18,
    className,
    showNativeTitle = true,
}: ContextUsageRingProps): React.JSX.Element {
    const { t } = useI18n();
    const hasPercent = percent != null && Number.isFinite(percent);
    const clamped = hasPercent ? clampContextPercent(percent) : 0;
    const tone = contextUsageTone(hasPercent ? clamped : null);

    const stroke = TONE_STROKE[tone];
    const track = "var(--mm-border, #e5e5e5)";
    const strokeWidth = 2.25;
    const radius = (size - strokeWidth) / 2;
    const circumference = 2 * Math.PI * radius;
    const dashOffset = circumference * (1 - clamped / 100);

    const title = useMemo(() => {
        if (!hasPercent) {
            return t("chatView.contextUsageUnavailable");
        }
        const usedLabel = tokens != null && Number.isFinite(tokens)
            ? formatContextTokenCount(tokens)
            : "—";
        const windowLabel = contextWindow != null && Number.isFinite(contextWindow)
            ? formatContextTokenCount(contextWindow)
            : "—";
        const percentLabel = clamped.toFixed(1).replace(/\.0$/, "");
        return t("chatView.contextUsage", {
            used: usedLabel,
            window: windowLabel,
            percent: percentLabel,
        });
    }, [clamped, contextWindow, hasPercent, t, tokens]);

    const percentLabel = hasPercent
        ? `${clamped.toFixed(0)}%`
        : "—";

    return (
        <span
            data-testid="context-usage-ring"
            data-tone={tone}
            // 与 Token 文案同构：h-7 + items-center + leading-none，避免嵌套高度造成纵向偏移
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 font-mono tabular-nums leading-none text-[12px] text-[var(--mm-text-secondary)] ${className ?? ""}`}
            title={showNativeTitle ? title : undefined}
            aria-hidden={showNativeTitle ? undefined : true}
            aria-label={showNativeTitle ? title : undefined}
            role={showNativeTitle ? "img" : undefined}
        >
            <svg
                width={size}
                height={size}
                viewBox={`0 0 ${size} ${size}`}
                className="shrink-0 -rotate-90"
                style={{ display: "block", flex: "0 0 auto" }}
                aria-hidden="true"
            >
                <circle
                    cx={size / 2}
                    cy={size / 2}
                    r={radius}
                    fill="none"
                    stroke={track}
                    strokeWidth={strokeWidth}
                />
                {hasPercent ? (
                    <circle
                        cx={size / 2}
                        cy={size / 2}
                        r={radius}
                        fill="none"
                        stroke={stroke}
                        strokeWidth={strokeWidth}
                        strokeLinecap="round"
                        strokeDasharray={circumference}
                        strokeDashoffset={dashOffset}
                    />
                ) : null}
            </svg>
            <span data-testid="context-usage-percent" className="leading-none">
                {percentLabel}
            </span>
        </span>
    );
}
