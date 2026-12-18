import { StrictMode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import { IllustrationPanel } from "../IllustrationPanel";
import { IllustrationPreviewError, IllustrationPreviewManager } from "../preview";
import {
  ILLUSTRATION_COMMANDS,
  IllustrationBridgeValidationError,
  TauriIllustrationBridge,
} from "../illustration-bridge";
import {
  validateIllustrationPreview,
  validateIllustrationSelection,
  previewDescriptorFromSnapshot,
  type PublicIllustrationSnapshot,
} from "../illustration-snapshot";
import { StudioHostValidationError, validateHostStatus } from "../../../host/studio-host-bridge";

import { png, handle, snapshot, preview, alternateDerivative, alternatePreview, oversizedSnapshot, readyStatus, notReadyStatus, hostStatus13 } from "./illustration-fixtures";

function stubBrowserPreviewPort(failingUrl?: string) {
  let serial = 0;
  const create = vi.fn(() => `blob:illustration-${++serial}`);
  const revoke = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
  vi.stubGlobal("Image", class {
    naturalWidth = 1;
    naturalHeight = 1;
    src = "";
    async decode() {
      if (this.src === failingUrl) throw new Error("decode failure");
    }
  });
  return { create, revoke };
}

describe("closed illustration frontend bridge", () => {
  beforeEach(() => invokeMock.mockReset());
  afterEach(() => vi.unstubAllGlobals());

  it("preserves the owner identifier grammar and rejects recognizable credentials", () => {
    const value = { ...snapshot, illustrationId: "rei.ai_v2", derivatives: [{ ...snapshot.derivatives[0]!, id: "web.preview_v1" }] };
    expect(validateIllustrationSelection({ cancelled: false, illustration: value })).toMatchObject({ illustration: { illustrationId: "rei.ai_v2" } });
    expect(validateIllustrationSelection({ cancelled: false, illustration: { ...value, illustrationId: "token-art" } })).toBeTruthy();
    for (const illustrationId of ["1invalid", "a".repeat(129), `asset.ghp_${"a".repeat(20)}`]) {
      expect(() => validateIllustrationSelection({ cancelled: false, illustration: { ...value, illustrationId } })).toThrow();
    }
  });

  it("dispatches only the two fixed Tauri commands and sanitizes public DTOs", async () => {
    invokeMock.mockResolvedValueOnce({ cancelled: false, illustration: snapshot });
    invokeMock.mockResolvedValueOnce(preview);
    const bridge = new TauriIllustrationBridge();
    const selected = await bridge.selectIllustration();
    const shown = await bridge.preview({ derivativeHandle: handle });
    expect(selected).toEqual({ cancelled: false, illustration: snapshot });
    expect(shown).toMatchObject({ derivativeHandle: handle, byteLength: png.byteLength });
    expect(invokeMock.mock.calls.map((call) => call[0])).toEqual([ILLUSTRATION_COMMANDS.select, ILLUSTRATION_COMMANDS.preview]);
    expect(invokeMock.mock.calls[0]?.[1]).toEqual({ kind: "carrier-directory" });
    expect(invokeMock.mock.calls[1]?.[1]).toEqual({ request: { derivativeHandle: handle } });
    expect(Object.isFrozen(selected)).toBe(true);
    expect(Object.isFrozen((selected as { illustration: object }).illustration)).toBe(true);
  });

  it("rejects paths, private metadata, accessors, and late calls without raw host details", async () => {
    const privateSnapshot = { ...snapshot, privatePath: "/private/secret" };
    expect(() => validateIllustrationSelection({ cancelled: false, illustration: privateSnapshot })).toThrow();
    const accessor = {};
    Object.defineProperty(accessor, "cancelled", { enumerable: true, get() { throw new Error("private"); } });
    expect(() => validateIllustrationSelection(accessor)).toThrow();
    expect(() => validateIllustrationPreview({ ...preview, alpha: "straight" })).toThrow();
    const bridge = new TauriIllustrationBridge();
    bridge.close();
    await expect(bridge.selectIllustration()).rejects.toBeInstanceOf(IllustrationBridgeValidationError);
    await expect(bridge.preview({ derivativeHandle: handle })).rejects.toBeInstanceOf(IllustrationBridgeValidationError);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("rejects unsafe provider tokens and source/preview bounds", () => {
    expect(() => validateIllustrationSelection({ cancelled: false, illustration: { ...snapshot, provider: "sk-live-secret" } })).toThrow();
    expect(() => validateIllustrationSelection({ cancelled: false, illustration: { ...snapshot, source: { ...snapshot.source, byteLength: 32 * 1_048_576 + 1 } } })).toThrow();
    expect(() => validateIllustrationPreview({ ...preview, width: 1_025 })).toThrow();
    expect(() => validateIllustrationPreview({ ...preview, byteLength: 4 * 1_048_576 + 1 })).toThrow();
  });

  it("accepts only the nested illustration capability for selected protocol 1.3", () => {
    expect(validateHostStatus(hostStatus13).selectedProtocolVersion).toBe("1.3");
    expect(validateHostStatus(hostStatus13).capabilities?.illustration?.state).toBe("read-only");
    const { illustration: _illustration, ...capabilities12 } = hostStatus13.capabilities;
    const status12 = { ...hostStatus13, selectedProtocolVersion: "1.2", capabilities: capabilities12 };
    expect(validateHostStatus(status12).selectedProtocolVersion).toBe("1.2");
    expect(() => validateHostStatus({ ...status12, selectedProtocolVersion: "1.3" })).toThrow(StudioHostValidationError);
    expect(() => validateHostStatus({ ...hostStatus13, capabilities: { ...hostStatus13.capabilities, illustration: undefined } })).toThrow(StudioHostValidationError);
  });
});

describe("read-only illustration panel", () => {
  it("uses the existing decoded-before-revoke manager and preserves last-good preview on failure", async () => {
    const events: string[] = [];
    let failed = false;
    let index = 0;
    const manager = new IllustrationPreviewManager({
      create: () => `blob:illustration-${++index}`,
      revoke: (url) => { events.push(`revoke:${url}`); },
      decode: async (url) => {
        events.push(`decode:${url}`);
        if (failed) throw new Error("untrusted decode detail");
        return { width: 1, height: 1 };
      },
    });
    const first = await manager.replace(preview, previewDescriptorFromSnapshot(snapshot.derivatives[0]!), () => true);
    expect(first).toBe("blob:illustration-1");
    failed = true;
    await expect(manager.replace(preview, previewDescriptorFromSnapshot(snapshot.derivatives[0]!), () => true)).rejects.toBeInstanceOf(IllustrationPreviewError);
    expect(manager.currentUrl).toBe(first);
    expect(events).toEqual(["decode:blob:illustration-1", "decode:blob:illustration-2", "revoke:blob:illustration-2"]);
    manager.dispose();
    expect(events).toContain("revoke:blob:illustration-1");
  });

  it("is invisible until a real Tauri host advertises ready protocol 1.3", () => {
    const bridge = {
      source: "fixture-test" as const,
      selectIllustration: vi.fn(),
      preview: vi.fn(),
      close: vi.fn(),
    };
    const { rerender } = render(<IllustrationPanel bridge={bridge} hostStatus={readyStatus} />);
    expect(screen.queryByTestId("illustration-panel")).toBeNull();
    rerender(<IllustrationPanel bridge={{ ...bridge, source: "rust-tauri" }} hostStatus={notReadyStatus} />);
    expect(screen.queryByTestId("illustration-panel")).toBeNull();
  });

  it("keeps oversized derivative metadata visible but never invokes its preview", async () => {
    const bridge = {
      source: "rust-tauri" as const,
      selectIllustration: vi.fn(async () => ({ cancelled: false as const, illustration: oversizedSnapshot })),
      preview: vi.fn(),
      close: vi.fn(),
    };
    render(<IllustrationPanel bridge={bridge} hostStatus={readyStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose illustration" }));
    await screen.findByText("Illustration ready. Choose a derivative to preview.");
    const button = screen.getByRole("button", { name: "Preview oversize" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId("illustration-preview-unavailable-oversize").textContent)
      .toContain("exceeds bounded preview limits");
    fireEvent.click(button);
    expect(bridge.preview).not.toHaveBeenCalled();
  });

  it("keeps unverified PNG alpha visible without offering an unusable preview", async () => {
    const bridge = {
      source: "rust-tauri" as const,
      selectIllustration: vi.fn(async () => ({ cancelled: false as const,
        illustration: { ...snapshot, derivatives: [{ ...snapshot.derivatives[0]!, alpha: "unknown" as const }] } })),
      preview: vi.fn(), close: vi.fn(),
    };
    render(<IllustrationPanel bridge={bridge} hostStatus={readyStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose illustration" }));
    await screen.findByText("Illustration ready. Choose a derivative to preview.");
    const button = screen.getByRole("button", { name: `Preview ${snapshot.derivatives[0]!.id}` }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText("Preview unavailable: PNG alpha verification is incomplete.")).toBeTruthy();
    fireEvent.click(button);
    expect(bridge.preview).not.toHaveBeenCalled();
  });

  it("keeps the last-good image descriptor when a replacement fails decoding", async () => {
    const { revoke } = stubBrowserPreviewPort("blob:illustration-2");
    const bridge = {
      source: "rust-tauri" as const,
      selectIllustration: vi.fn(async () => ({
        cancelled: false as const,
        illustration: { ...snapshot, derivatives: [snapshot.derivatives[0]!, alternateDerivative] },
      })),
      preview: vi.fn().mockResolvedValueOnce(preview).mockResolvedValueOnce(alternatePreview),
      close: vi.fn(),
    };
    render(<IllustrationPanel bridge={bridge} hostStatus={readyStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose illustration" }));
    await screen.findByText("Illustration ready. Choose a derivative to preview.");
    fireEvent.click(screen.getByRole("button", { name: "Preview main" }));
    await screen.findByAltText("Illustration derivative main");
    fireEvent.click(screen.getByRole("button", { name: "Preview alternate" }));
    await screen.findByText("Illustration preview unavailable.");
    expect(screen.getByAltText("Illustration derivative main")).toBeTruthy();
    expect(screen.queryByAltText("Illustration derivative alternate")).toBeNull();
    expect(screen.getByTestId("illustration-preview").querySelector("figcaption")?.textContent)
      .toBe("1×1 · image/png");
    expect(revoke).toHaveBeenCalledWith("blob:illustration-2");
  });

  it("keeps the panel read-only and ignores a picker response after the host leaves ready", async () => {
    let resolveSelection!: (value: { cancelled: false; illustration: PublicIllustrationSnapshot }) => void;
    const bridge = {
      source: "rust-tauri" as const,
      selectIllustration: vi.fn(() => new Promise<{ cancelled: false; illustration: PublicIllustrationSnapshot }>((resolve) => { resolveSelection = resolve; })),
      preview: vi.fn(),
      close: vi.fn(),
    };
    const { rerender } = render(<IllustrationPanel bridge={bridge} hostStatus={readyStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose illustration" }));
    rerender(<IllustrationPanel bridge={bridge} hostStatus={notReadyStatus} />);
    resolveSelection({ cancelled: false, illustration: snapshot });
    await waitFor(() => expect(screen.queryByTestId("illustration-panel")).toBeNull());
    expect(screen.queryByText("main")).toBeNull();
    expect(screen.queryByRole("button", { name: /author|export|install/i })).toBeNull();
  });

  it("suppresses a late picker response after a real unmount", async () => {
    let resolveSelection!: (value: { cancelled: false; illustration: PublicIllustrationSnapshot }) => void;
    const bridge = {
      source: "rust-tauri" as const,
      selectIllustration: vi.fn(() => new Promise<{ cancelled: false; illustration: PublicIllustrationSnapshot }>((resolve) => { resolveSelection = resolve; })),
      preview: vi.fn(),
      close: vi.fn(),
    };
    const rendered = render(<IllustrationPanel bridge={bridge} hostStatus={readyStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose illustration" }));
    rendered.unmount();
    resolveSelection({ cancelled: false, illustration: snapshot });
    await Promise.resolve();
    expect(rendered.container.innerHTML).toBe("");
  });

  it("suppresses a late preview response after a real unmount", async () => {
    let resolvePreview!: (value: typeof preview) => void;
    const bridge = {
      source: "rust-tauri" as const,
      selectIllustration: vi.fn(async () => ({ cancelled: false as const, illustration: snapshot })),
      preview: vi.fn(() => new Promise<typeof preview>((resolve) => { resolvePreview = resolve; })),
      close: vi.fn(),
    };
    const rendered = render(<IllustrationPanel bridge={bridge} hostStatus={readyStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose illustration" }));
    await screen.findByText("Illustration ready. Choose a derivative to preview.");
    fireEvent.click(screen.getByRole("button", { name: "Preview main" }));
    rendered.unmount();
    resolvePreview(preview);
    await Promise.resolve();
    expect(rendered.container.innerHTML).toBe("");
  });

  it("recreates its preview manager across StrictMode replay and revokes on unmount", async () => {
    const { revoke } = stubBrowserPreviewPort();
    const bridge = {
      source: "rust-tauri" as const,
      selectIllustration: vi.fn(async () => ({ cancelled: false as const, illustration: snapshot })),
      preview: vi.fn(async () => preview),
      close: vi.fn(),
    };
    const rendered = render(
      <StrictMode>
        <IllustrationPanel bridge={bridge} hostStatus={readyStatus} />
      </StrictMode>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Choose illustration" }));
    await screen.findByText("Illustration ready. Choose a derivative to preview.");
    fireEvent.click(screen.getByRole("button", { name: "Preview main" }));
    await screen.findByAltText("Illustration derivative main");
    rendered.unmount();
    expect(revoke).toHaveBeenCalledWith("blob:illustration-1");
  });

  it("previews when clicked before the manager swap for a new selection runs", async () => {
    stubBrowserPreviewPort();
    let resolveSelection!: (value: { cancelled: false; illustration: PublicIllustrationSnapshot }) => void;
    const bridge = {
      source: "rust-tauri" as const,
      selectIllustration: vi.fn(() => new Promise<{ cancelled: false; illustration: PublicIllustrationSnapshot }>((resolve) => { resolveSelection = resolve; })),
      preview: vi.fn(async () => preview),
      close: vi.fn(),
    };
    render(<IllustrationPanel bridge={bridge} hostStatus={readyStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose illustration" }));
    // Outside act, React commits the selection and runs its passive effects
    // in separate scheduler tasks. Polling with setImmediate observes the
    // commit before the manager-swap effect runs, and the click lands there.
    const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined };
    const { setImmediate } = globalThis as unknown as { setImmediate: (callback: () => void) => void };
    const actEnvironment = environment.IS_REACT_ACT_ENVIRONMENT;
    environment.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      resolveSelection({ cancelled: false, illustration: snapshot });
      const ready = "Illustration ready. Choose a derivative to preview.";
      for (let turn = 0; turn < 50 && screen.queryByText(ready) === null; turn += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(screen.queryByText(ready)).not.toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Preview main" }));
      await waitFor(() => expect(screen.getByAltText("Illustration derivative main")).toBeTruthy());
      expect(screen.getByText("Illustration preview ready.")).toBeTruthy();
    } finally {
      environment.IS_REACT_ACT_ENVIRONMENT = actEnvironment;
    }
  });

  it("ignores a late preview response after a newer picker result", async () => {
    let resolvePreview!: (value: typeof preview) => void;
    const bridge = {
      source: "rust-tauri" as const,
      selectIllustration: vi.fn(async () => ({ cancelled: false as const, illustration: snapshot })),
      preview: vi.fn(() => new Promise<typeof preview>((resolve) => { resolvePreview = resolve; })),
      close: vi.fn(),
    };
    const { rerender } = render(<IllustrationPanel bridge={bridge} hostStatus={readyStatus} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose illustration" }));
    expect(await screen.findByText("Illustration ready. Choose a derivative to preview.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Preview main" }));
    rerender(<IllustrationPanel bridge={bridge} hostStatus={notReadyStatus} />);
    resolvePreview(preview);
    await waitFor(() => expect(screen.queryByTestId("illustration-preview")).toBeNull());
    expect(screen.queryByTestId("illustration-panel")).toBeNull();
  });
});

