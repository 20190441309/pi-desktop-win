// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import {
    ContextUsageRing,
    clampContextPercent,
    contextUsageTone,
    formatContextTokenCount,
} from "./ContextUsageRing";

vi.mock("../../i18n", () => ({
    useI18n: () => ({
        t: (key: string, params?: Record<string, string>) => {
            if (key === "chatView.contextUsageUnavailable") return "Context usage unavailable";
            if (key === "chatView.contextUsage") {
                return `Context ${params?.used} / ${params?.window} (${params?.percent}%)`;
            }
            return key;
        },
    }),
}));

describe("context usage helpers", () => {
    it("clamps percent into 0–100", () => {
        expect(clampContextPercent(-5)).toBe(0);
        expect(clampContextPercent(42)).toBe(42);
        expect(clampContextPercent(150)).toBe(100);
    });

    it("maps threshold tones", () => {
        expect(contextUsageTone(null)).toBe("idle");
        expect(contextUsageTone(12)).toBe("default");
        expect(contextUsageTone(60)).toBe("warning");
        expect(contextUsageTone(90)).toBe("error");
    });

    it("formats compact token counts", () => {
        expect(formatContextTokenCount(420)).toBe("420");
        expect(formatContextTokenCount(12_300)).toBe("12.3K");
        expect(formatContextTokenCount(2_000_000)).toBe("2M");
    });
});

describe("ContextUsageRing", () => {
    it("renders empty state when percent is missing", () => {
        render(<ContextUsageRing />);
        const root = screen.getByTestId("context-usage-ring");
        expect(root.getAttribute("data-tone")).toBe("idle");
        expect(root.getAttribute("aria-label")).toBe("Context usage unavailable");
        expect(screen.getByTestId("context-usage-percent").textContent).toBe("—");
    });

    it("renders percent and tooltip from context usage", () => {
        render(
            <ContextUsageRing percent={21} tokens={42_000} window={200_000} />,
        );
        const root = screen.getByTestId("context-usage-ring");
        expect(root.getAttribute("data-tone")).toBe("default");
        expect(root.getAttribute("aria-label")).toBe("Context 42K / 200K (21%)");
        expect(screen.getByTestId("context-usage-percent").textContent).toBe("21%");
    });

    it("uses warning tone at 60%+", () => {
        render(<ContextUsageRing percent={72} tokens={72_000} window={100_000} />);
        expect(screen.getByTestId("context-usage-ring").getAttribute("data-tone")).toBe("warning");
    });
});
