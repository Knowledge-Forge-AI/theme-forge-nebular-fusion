import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

import { BUILTIN_FORGE_CONSOLE_PROFILE } from "../features/application-theme/builtin-profiles";
import type { AppThemeMaterialCompileResult, AppThemeOpenedDocument } from "../features/application-theme/types";
import { ApplicationThemeLab } from "../features/application-theme/ApplicationThemeLab";
import { MockAppThemeBridge, TauriAppThemeBridge } from "../features/application-theme/app-theme-bridge";

function custodyDocument(overrides: Partial<AppThemeOpenedDocument> = {}): AppThemeOpenedDocument {
  return {
    documentId: "custody-document-1",
    displayName: "forge-console.profile.json",
    schemaVersion: "tf-paired-profile-v1",
    aliasResolved: false,
    verificationStatus: "verified",
    isTransformed: false,
    semantic: "validated",
    rawSourceSha256: "a".repeat(64),
    normalizedSha256: "b".repeat(64),
    ownerBinding: {
      inputOrigin: "source-bytes",
      rawSourceSha256: "a".repeat(64),
      verificationStatus: "verified",
      isTransformed: false,
      byteLength: 512,
      normalizedSha256: "b".repeat(64),
    },
    editable: true,
    profile: JSON.parse(JSON.stringify(BUILTIN_FORGE_CONSOLE_PROFILE)),
    ...overrides,
  };
}

function minimalV2Document(overrides: Partial<AppThemeOpenedDocument> = {}): AppThemeOpenedDocument {
  const mode = {
    canvas: "#09090b",
    canvasText: "#fafafa",
    surface: "#18181b",
    surfaceText: "#fafafa",
    elevatedSurface: "#27272a",
    elevatedSurfaceText: "#fafafa",
    primaryAction: "#02c39a",
    primaryActionText: "#09090b",
    secondaryAction: "#27272a",
    secondaryActionText: "#fafafa",
    mutedSurface: "#09090b",
    mutedText: "#a1a1aa",
    highlight: "#02c39a",
    highlightText: "#09090b",
    danger: "#450a0a",
    dangerText: "#fee2e2",
    border: "#3f3f46",
    fieldBorder: "#27272a",
    focus: "#02c39a",
  };
  const document = custodyDocument({
    schemaVersion: "tf-paired-profile-v2",
    verificationStatus: "verified",
    semantic: "validated",
    editable: false,
    canonicalDigest: "c".repeat(64),
    ownerBinding: {
      inputOrigin: "source-bytes",
      rawSourceSha256: "a".repeat(64),
      verificationStatus: "verified",
      isTransformed: false,
      byteLength: 768,
      canonicalDigest: "c".repeat(64),
    },
    readonlyReason: "V2 editing is unavailable.",
    v2Profile: {
      schemaVersion: "tf-paired-profile-v2",
      name: "Verified V2",
      version: "2.1.0",
      description: "Read-only v2 custody",
      color: { light: mode, dark: mode },
    },
    ...overrides,
  });
  delete document.profile;
  delete document.normalizedSha256;
  return document;
}

function materialResult(uiRevision: number, transformed: boolean): AppThemeMaterialCompileResult {
  const digest = "d".repeat(64);
  return {
    schemaVersion: "tfss.studio-material-compile-v1",
    status: "success",
    valid: true,
    uiRevision,
    preview: {
      schemaVersion: "tfss.studio-material-preview-v1",
      baseCss: ":root { --material-base: source; }",
      ...(transformed ? { materialCss: ":root { --material-preview: source-tint; }" } : {}),
      ...(transformed ? { materialSchemaVersion: "tfss.material-v1" as const } : {}),
      digests: {
        baseInputDigest: digest,
        baseOutputDigest: digest,
        baseReportDigest: digest,
        ...(transformed
          ? {
              materialInputDigest: digest,
              materialSidecarOutputDigest: digest,
              materialDescriptorDigest: digest,
              materialCssOutputDigest: digest,
            }
          : {}),
      },
      verification: {
        verificationStatus: transformed ? "transformed" : "verified",
        isTransformed: transformed,
        sourceProfileSha256: digest,
        canonicalProfileSha256: digest,
        canonicalDigest: digest,
        originalSourceProfileSha256: digest,
      },
      diagnostics: [{
        code: transformed ? "MATERIAL_SIDECAR_COMPILED" : "MATERIAL_SIDECAR_OMITTED",
        severity: "info",
      }],
    },
    details: [],
  };
}

async function openCustodyDocument(document: AppThemeOpenedDocument) {
  const bridge = new MockAppThemeBridge();
  bridge.openProfile = vi.fn(async () => ({ cancelled: false, document }));
  const compile = vi.spyOn(bridge, "pairedCompile");
  const save = vi.spyOn(bridge, "saveProfile");
  const rendered = render(<ApplicationThemeLab bridge={bridge} />);
  await screen.findByText("Paired theme compilation succeeded.");
  compile.mockClear();
  const previousFrames = Array.from(rendered.container.querySelectorAll("iframe"));
  fireEvent.click(screen.getByRole("button", { name: "Open Profile…" }));
  await screen.findByText(`Document: ${document.displayName}`);
  return { bridge, compile, save, previousFrames, ...rendered };
}

describe("Tauri material bridge response shape", () => {
  it("preserves native omission of optional material and lineage fields", async () => {
    invokeMock.mockReset();
    const digest = "e".repeat(64);
    const nativeSuccess: AppThemeMaterialCompileResult = {
      schemaVersion: "tfss.studio-material-compile-v1",
      status: "success",
      valid: true,
      uiRevision: 9,
      preview: {
        schemaVersion: "tfss.studio-material-preview-v1",
        baseCss: ":root { --material-base: source; }",
        digests: {
          baseInputDigest: digest,
          baseOutputDigest: digest,
          baseReportDigest: digest,
        },
        verification: {
          verificationStatus: "verified",
          isTransformed: false,
          sourceProfileSha256: digest,
          canonicalProfileSha256: digest,
          canonicalDigest: digest,
          originalSourceProfileSha256: digest,
        },
        diagnostics: [{ code: "MATERIAL_SIDECAR_OMITTED", severity: "info" }],
      },
      details: [],
    };
    const nativeError: AppThemeMaterialCompileResult = {
      schemaVersion: "tfss.studio-material-compile-v1",
      status: "error",
      valid: false,
      uiRevision: 10,
      errorCode: "API_UNAVAILABLE",
      error: "Solar material compiler unavailable.",
      details: [],
    };
    invokeMock.mockResolvedValueOnce(nativeSuccess).mockResolvedValueOnce(nativeError);

    const bridge = new TauriAppThemeBridge();
    const controls = { solidFallback: "source-tint" } as const;
    const success = await bridge.pairedMaterialCompile("opaque-document", controls, 9);
    const error = await bridge.pairedMaterialCompile("opaque-document", controls, 10);

    expect(success).toEqual(nativeSuccess);
    expect(success.preview?.materialCss).toBeUndefined();
    expect(success.preview?.verification.parentSourceProfileSha256).toBeUndefined();
    expect(error).toEqual(nativeError);
    expect(error.preview).toBeUndefined();
    expect(invokeMock).toHaveBeenNthCalledWith(1, "studio_app_theme_paired_material_compile", {
      request: { documentId: "opaque-document", controls, uiRevision: 9 },
    });
    expect(invokeMock).toHaveBeenNthCalledWith(2, "studio_app_theme_paired_material_compile", {
      request: { documentId: "opaque-document", controls, uiRevision: 10 },
    });
  });
});

describe("Nebular material preview", () => {
  it("keeps verified-v2 material replacement transient and applies only returned base/material CSS", async () => {
    const document = minimalV2Document({ displayName: "material-v2.json" });
    const { bridge, container, save } = await openCustodyDocument(document);
    const materialCompile = vi.spyOn(bridge, "pairedMaterialCompile").mockImplementation(
      async (_documentId, controls, uiRevision = 0) => materialResult(uiRevision, controls.material !== undefined),
    );

    const activation = screen.getByRole("checkbox", { name: "Replace source material for preview" }) as HTMLInputElement;
    expect(activation.checked).toBe(false);
    expect((screen.getByRole("button", { name: "Preview Material" }) as HTMLButtonElement).disabled).toBe(true);
    expect(materialCompile).not.toHaveBeenCalled();

    fireEvent.click(activation);
    expect(activation.checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Preview Material" }));

    await waitFor(() => expect(materialCompile).toHaveBeenCalledWith(
      document.documentId,
      expect.objectContaining({
        solidFallback: "source-tint",
        material: {
          light: {
            panelAlpha: 0.74,
            borderAlpha: 0.42,
            blur: "4px",
            saturation: 1.15,
            reducedTransparency: "preserve",
          },
          dark: {
            panelAlpha: 0.74,
            borderAlpha: 0.42,
            blur: "4px",
            saturation: 1.15,
            reducedTransparency: "preserve",
          },
        },
      }),
      expect.any(Number),
    ));
    expect(await screen.findByText("Nebular material preview updated.")).toBeTruthy();
    expect(container.textContent).not.toContain("/private/");
    expect(screen.getByRole("button", { name: "Save Original" })).toBeTruthy();

    const frame = screen.getByTitle("Application Theme Live Preview") as HTMLIFrameElement;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    fireEvent.load(frame);
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "tfss:apply-theme",
        css: expect.stringContaining("--material-preview: source-tint"),
      }),
      "*",
    );
    const postedTheme = postMessage.mock.calls.at(-1)?.[0] as { css?: string } | undefined;
    expect(postedTheme?.css).not.toContain(document.rawSourceSha256);
    expect(postedTheme?.css).not.toContain("/private/");
    postMessage.mockRestore();

    fireEvent.click(screen.getByRole("button", { name: "Save Original" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ documentId: document.documentId, saveMode: "original" }));
  });

  it("discards a stale material result after the read-only v2 document is reset", async () => {
    const document = minimalV2Document({ displayName: "stale-material-v2.json" });
    const { bridge } = await openCustodyDocument(document);
    let resolveMaterial!: (result: AppThemeMaterialCompileResult) => void;
    bridge.pairedMaterialCompile = vi.fn(
      () => new Promise<AppThemeMaterialCompileResult>((resolve) => { resolveMaterial = resolve; }),
    );

    fireEvent.click(screen.getByRole("checkbox", { name: "Replace source material for preview" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview Material" }));
    expect(screen.getByRole("button", { name: "Previewing Material…" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Reset editor profile" }));
    resolveMaterial(materialResult(2, true));

    await waitFor(() => expect(screen.getByText("Editor reset to its bundled profile. Selected application appearance is unchanged.")).toBeTruthy());
    expect(screen.queryByText("Nebular material preview updated.")).toBeNull();
    expect(screen.queryByTestId("material-preview-controls")).toBeNull();
  });
});
