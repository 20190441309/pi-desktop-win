// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ContextUsagePopover } from "./ContextUsagePopover";

const addToastMock = vi.fn();
const runBuiltinSlashCommandMock = vi.fn();

vi.mock("../../i18n", () => ({
    useI18n: () => ({
        t: (key: string, params?: Record<string, string>) => {
            if (key === "chatView.contextUsage") {
                return `Context ${params?.used} / ${params?.window} (${params?.percent}%)`;
            }
            if (key === "chatView.contextUsageUnavailable") return "Context usage unavailable";
            if (key === "chatView.contextPanel.title") return "Context usage";
            if (key === "chatView.contextPanel.usedLine") {
                return `Used ${params?.used} / ${params?.window}`;
            }
            if (key === "chatView.contextPanel.rows.context") return "Current context";
            if (key === "chatView.contextPanel.rows.sessionTotal") return "Session total tokens";
            if (key === "chatView.contextPanel.rows.model") return "Model";
            if (key === "chatView.contextPanel.footnote") return "No category breakdown";
            if (key === "chatView.contextPanel.compact") return "Compact current session";
            if (key === "chatView.contextPanel.compacting") return "Compacting…";
            if (key === "chatView.contextPanel.compactTriggered") return "Context compaction triggered";
            if (key === "chatView.contextPanel.compactFailed") return "Compaction failed";
            if (key === "chatView.contextPanel.compactUnavailable") return "Cannot compact";
            if (key === "common.close") return "Close";
            return key;
        },
    }),
}));

vi.mock("../../stores/toast-store", () => ({
    addToast: (...args: unknown[]) => addToastMock(...args),
}));

vi.mock("../../utils/logger", () => ({
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

describe("ContextUsagePopover", () => {
    beforeEach(() => {
        addToastMock.mockReset();
        runBuiltinSlashCommandMock.mockReset();
        runBuiltinSlashCommandMock.mockResolvedValue({
            handled: true,
            command: "compact",
            action: "compact",
            message: "ok",
        });
        Object.defineProperty(window, "piAPI", {
            configurable: true,
            value: {
                runBuiltinSlashCommand: runBuiltinSlashCommandMock,
            },
        });
    });

    it("opens a detail panel when the ring trigger is clicked", () => {
        render(
            <ContextUsagePopover
                percent={25.4}
                tokens={254_300}
                window={1_000_000}
                sessionTotalTokens={8300}
                modelLabel="demo/model"
                workspaceId="ws_1"
                agentId="agent_1"
            />,
        );

        fireEvent.click(screen.getByTestId("context-usage-trigger"));

        expect(screen.getByTestId("context-usage-panel")).toBeTruthy();
        expect(screen.getByTestId("context-usage-panel-percent").textContent).toBe("25.4%");
        expect(screen.getByText("Used 254.3K / 1M")).toBeTruthy();
        expect(screen.getByText("Compact current session")).toBeTruthy();
    });

    it("triggers compact via runBuiltinSlashCommand", async () => {
        render(
            <ContextUsagePopover
                percent={40}
                tokens={40_000}
                window={100_000}
                workspaceId="ws_1"
                agentId="agent_1"
            />,
        );

        fireEvent.click(screen.getByTestId("context-usage-trigger"));
        fireEvent.click(screen.getByTestId("context-usage-compact"));

        await waitFor(() => {
            expect(runBuiltinSlashCommandMock).toHaveBeenCalledWith({
                workspaceId: "ws_1",
                agentId: "agent_1",
                command: "compact",
                args: "",
            });
        });
        expect(addToastMock).toHaveBeenCalled();
    });

    it("disables compact while streaming", () => {
        render(
            <ContextUsagePopover
                percent={10}
                tokens={10_000}
                window={100_000}
                workspaceId="ws_1"
                isStreaming
            />,
        );

        fireEvent.click(screen.getByTestId("context-usage-trigger"));
        expect((screen.getByTestId("context-usage-compact") as HTMLButtonElement).disabled).toBe(true);
    });
});
