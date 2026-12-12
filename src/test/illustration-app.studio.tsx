import { StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import { App } from "../app/App";
import { MockThemeLabBridge } from "../features/theme-lab/test/mock-bridge";
import { TauriIllustrationBridge } from "../features/illustration/illustration-bridge";
import { hostStatus13, preview, snapshot } from "../features/illustration/test/illustration-fixtures";
import { validateHostStatus } from "../host/studio-host-bridge";
import type { StudioHostBridge, StudioHostStateEvent } from "../protocol/contracts";

function hostFixture() {
  const status = validateHostStatus(hostStatus13);
  let notify: ((event: StudioHostStateEvent) => void) | undefined;
  const host: StudioHostBridge = {
    source: "rust-tauri",
    getStatus: async () => status,
    startHost: async (callback) => {
      notify = callback;
      callback({ schemaVersion: 1, sequence: 1, state: "ready" });
      return status;
    },
    selectProject: async () => ({ cancelled: true }),
    selectSource: async () => ({ cancelled: true }),
    shutdownHost: async () => undefined,
    close: () => undefined,
  };
  return { host, restartBatched: () => {
    if (notify === undefined) throw new Error("Synthetic host was not started");
    notify({ schemaVersion: 1, sequence: 2, state: "stopping" });
    notify({ schemaVersion: 1, sequence: 3, state: "ready" });
  } };
}

describe("illustration ownership in the actual App shell", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "studio_select_illustration") return { cancelled: false, illustration: snapshot };
      if (command === "studio_illustration_preview") return preview;
      throw new Error("Unexpected synthetic host operation");
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("does not terminal-close the startup-owned bridge during StrictMode effect replay", async () => {
    const { host } = hostFixture();
    const illustration = new TauriIllustrationBridge();
    const close = vi.spyOn(illustration, "close");
    render(<StrictMode><App hostBridge={host} themeLabBridge={new MockThemeLabBridge()} illustrationBridge={illustration} /></StrictMode>);
    const destination = await screen.findByRole("button", { name: "Illustration" });
    await waitFor(() => expect((destination as HTMLButtonElement).disabled).toBe(false));
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(destination);
    fireEvent.click(screen.getByRole("button", { name: "Choose illustration" }));
    await screen.findByText("Illustration ready. Choose a derivative to preview.");
    expect(invokeMock).toHaveBeenCalledWith("studio_select_illustration", { kind: "carrier-directory" });
  });

  it("retires the displayed carrier when a batched restart ends in ready again", async () => {
    let serial = 0;
    const revoke = vi.fn();
    vi.stubGlobal("URL", { createObjectURL: () => `blob:app-${++serial}`, revokeObjectURL: revoke });
    vi.stubGlobal("Image", class { src = ""; naturalWidth = 1; naturalHeight = 1; async decode() {} });
    const { host, restartBatched } = hostFixture();
    render(<App hostBridge={host} themeLabBridge={new MockThemeLabBridge()} illustrationBridge={new TauriIllustrationBridge()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Restart sidecar" }));
    const destination = await screen.findByRole("button", { name: "Illustration" });
    await waitFor(() => expect((destination as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(destination);
    fireEvent.click(screen.getByRole("button", { name: "Choose illustration" }));
    await screen.findByText("Illustration ready. Choose a derivative to preview.");
    fireEvent.click(screen.getByRole("button", { name: "Preview main" }));
    await screen.findByAltText("Illustration derivative main");
    act(() => restartBatched());
    await waitFor(() => expect(screen.queryByAltText("Illustration derivative main")).toBeNull());
    expect(revoke).toHaveBeenCalledWith("blob:app-1");
    expect(screen.getByText("No illustration selected.")).toBeTruthy();
  });
});
