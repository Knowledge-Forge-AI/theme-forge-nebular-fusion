// @vitest-environment jsdom
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { ActionToolbar, type ActionToolbarProps } from "../components/ActionToolbar";
import {
  TauriVectorGraphicsBridge, VectorGraphicsValidationError, validateWebpEncoderStatus,
} from "../vector-graphics-bridge";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const ready = { state: "ready", chosen: false, version: "7.1.2-8" } as const;
const missing = { state: "missing", chosen: false, message: "Install ImageMagick 7 to export WebP." } as const;

it("accepts only consistent encoder status and never a path", () => {
  expect(validateWebpEncoderStatus(ready)).toEqual({ ...ready, message: undefined });
  expect(validateWebpEncoderStatus(missing)).toEqual({ ...missing, version: undefined });
  for (const bad of [
    { ...ready, path: "/opt/homebrew/bin/magick" },
    { ...ready, version: undefined },
    { ...ready, message: "also a message" },
    { ...ready, version: "7 <b>" },
    { ...missing, version: "7.1.2-8" },
    { ...missing, message: undefined },
    { ...missing, state: "found" },
    { ...missing, chosen: "no" },
  ]) {
    expect(() => validateWebpEncoderStatus(bad)).toThrow(VectorGraphicsValidationError);
  }
});

it("asks the host to pick ImageMagick with no arguments and validates the reply", async () => {
  vi.mocked(invoke).mockResolvedValueOnce({ ...ready, chosen: true });
  await expect(new TauriVectorGraphicsBridge().chooseWebpEncoder()).resolves.toMatchObject({ state: "ready", chosen: true });
  expect(invoke).toHaveBeenLastCalledWith("studio_scene_choose_webp_encoder");
  vi.mocked(invoke).mockResolvedValueOnce({ ...ready, path: "/usr/bin/magick" });
  await expect(new TauriVectorGraphicsBridge().chooseWebpEncoder()).rejects.toBeInstanceOf(VectorGraphicsValidationError);
});

function toolbar(overrides: Partial<ActionToolbarProps>) {
  const props: ActionToolbarProps = {
    revision: 1, dirty: false, isActionInProgress: false, pendingSavePlan: null, pendingExportPlan: null,
    onNewScene: vi.fn(), onOpenScene: vi.fn(), onImportSvg: vi.fn(), onInitiateSavePlan: vi.fn(),
    onApplySavePlan: vi.fn(), onCancelSavePlan: vi.fn(), onInitiateExportPlan: vi.fn(),
    onApplyExportPlan: vi.fn(), onCancelExportPlan: vi.fn(), onBindTokens: vi.fn(),
    ...overrides,
  };
  render(<ActionToolbar {...props} />);
  return props;
}

it("hides WebP export until the host reports a ready encoder", () => {
  toolbar({});
  expect(screen.queryByRole("button", { name: "Export WebP Plan" })).toBeNull();
  expect(screen.queryByTestId("webp-encoder-message")).toBeNull();
});

it("sends only the WebP options the user changed", () => {
  const props = toolbar({ webpEncoder: { ...ready, message: undefined }, exportArtboard: { width: 1024, height: 1536, viewBox: [0, 0, 1024, 1536] } });
  fireEvent.click(screen.getByRole("button", { name: "Export WebP Plan" }));
  expect(props.onInitiateExportPlan).toHaveBeenLastCalledWith("webp", undefined, undefined, undefined, undefined);

  expect([...screen.getByLabelText("WebP width").querySelectorAll("option")].map(o => o.textContent))
    .toEqual(["Original width", "384 px", "512 px", "768 px"]);
  fireEvent.change(screen.getByLabelText("WebP width"), { target: { value: "512" } });
  fireEvent.change(screen.getByLabelText("WebP resize filter"), { target: { value: "Mitchell" } });
  fireEvent.change(screen.getByLabelText("WebP quality"), { target: { value: "96" } });
  fireEvent.click(screen.getByLabelText("Sharp chroma"));
  fireEvent.click(screen.getByRole("button", { name: "Export WebP Plan" }));
  expect(props.onInitiateExportPlan).toHaveBeenLastCalledWith("webp", 512, 96, true, "Mitchell");
});

it("shows the install message and a chooser when ImageMagick is missing", () => {
  const onChooseWebpEncoder = vi.fn();
  toolbar({ webpEncoder: { ...missing, version: undefined }, onChooseWebpEncoder });
  expect(screen.queryByRole("button", { name: "Export WebP Plan" })).toBeNull();
  expect(screen.getByTestId("webp-encoder-message").textContent).toContain("Install ImageMagick 7");
  fireEvent.click(screen.getByRole("button", { name: "Choose ImageMagick" }));
  expect(onChooseWebpEncoder).toHaveBeenCalledOnce();
});

it("confirms a WebP plan with what was asked for", () => {
  toolbar({ pendingExportPlan: {
    planId: "p", targetKind: "webp", targetDisplayName: "hero.webp", cancelled: false,
    requestedOutputWidth: 512, requestedQuality: 96, sharpChroma: true,
  } as ActionToolbarProps["pendingExportPlan"] });
  expect(screen.getByTestId("export-plan-box").textContent).toContain("hero.webp");
  expect(screen.getByTestId("export-plan-box").textContent).toContain("512 px wide · Fine detail (96) · Sharp chroma");
});
