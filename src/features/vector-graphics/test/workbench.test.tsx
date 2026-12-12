// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { VectorGraphicsLab } from "../components/VectorGraphicsLab";
import { MockVectorGraphicsBridge } from "../mock-bridge";
import { validateImportResponse, VectorGraphicsValidationError } from "../vector-graphics-bridge";

describe("Vector Graphics Workbench (VectorGraphicsLab)", () => {
  let createdBlobUrls: string[] = [];
  let revokedBlobUrls: string[] = [];

  beforeEach(() => {
    createdBlobUrls = [];
    revokedBlobUrls = [];
    vi.stubGlobal("Image", class {
      src = "";
      decode = vi.fn().mockResolvedValue(undefined);
    });

    globalThis.URL.createObjectURL = vi.fn((blob: Blob) => {
      const url = `blob:test-svg/${createdBlobUrls.length + 1}`;
      createdBlobUrls.push(url);
      return url;
    });

    globalThis.URL.revokeObjectURL = vi.fn((url: string) => {
      revokedBlobUrls.push(url);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders the Vector Graphics Lab and compiles initial inert blob preview", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);

    expect(await screen.findByRole("heading", { name: "Vector Graphics Lab" })).toBeTruthy();
    expect(await screen.findByText("Revision 1")).toBeTruthy();

    // Verify inert <img> element rendering (TFSB63A: inert img Blob engine SVG only)
    const img = await screen.findByTestId("inert-blob-img");
    expect(img).toBeTruthy();
    expect(img.tagName.toLowerCase()).toBe("img");
    expect((img as HTMLImageElement).src).toContain("blob:test-svg/");

    // Verify metrics bar
    expect(await screen.findByTestId("metrics-bar")).toBeTruthy();
    expect(screen.getByText(/Elements: 3/)).toBeTruthy();
  });

  it("requests suggestions for the selected revision without submitting an edit", async () => {
    const suggestPathSplits = vi.fn().mockResolvedValue({
      pathId: "compound",
      vertical: { available: 1, candidates: [{ coordinate: 14, range: [10, 19], beforeContours: 1, afterContours: 1 }] },
      horizontal: { available: 0, candidates: [] },
    });
    const bridge = Object.assign(new MockVectorGraphicsBridge(), { suggestPathSplits });
    bridge.scene = {
      ...bridge.scene,
      profile: "illustration",
      elements: [{
        type: "path", id: "compound", d: "M0 0H9V10H0Z M20 0H29V10H20Z",
        presentation: { fill: { type: "solid", color: "#101010" } },
      }],
    };
    const getStatus = bridge.getStatus.bind(bridge);
    vi.spyOn(bridge, "getStatus").mockImplementation(async request => ({
      ...await getStatus(request), scene: bridge.scene,
    }));
    render(<VectorGraphicsLab bridge={bridge} />);
    await screen.findByTestId("inert-blob-img");
    fireEvent.click(screen.getByRole("tab", { name: /Layers/ }));
    fireEvent.click(screen.getByRole("option", { name: /compound/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Shape Inspector" }));
    fireEvent.click(screen.getByRole("button", { name: "Find cut suggestions" }));
    fireEvent.click(await screen.findByRole("button", { name: "Use cut 14" }));
    expect(suggestPathSplits).toHaveBeenCalledWith({
      pathId: "compound",
      expected: expect.objectContaining({
        sessionId: bridge.sessionId, revision: bridge.revision, draftInputDigest: bridge.draftInputDigest,
      }),
    });
    expect((screen.getByLabelText("Vertical cut (x)") as HTMLInputElement).value).toBe("14");
    expect(bridge.calls.some(call => call.command === "editScene")).toBe(false);
  });

  it("adopts a validated PNG preview from SVG import without recompiling the draft", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const bridge = new MockVectorGraphicsBridge();
    const compile = vi.spyOn(bridge, "compileScene");
    const importSvg = bridge.importSvg.bind(bridge);
    const svgDigest = `sha256:${"1".repeat(64)}`;
    vi.spyOn(bridge, "importSvg").mockImplementation(async request => {
      const result = await importSvg(request);
      const initial = await compile.mock.results[0]?.value;
      if (!result.draft || !initial?.receipt || !initial.metrics) throw new Error("Missing preview fixture");
      return validateImportResponse({
        ...result,
        draft: {
          ...result.draft,
          compiled: {
            svgDigest,
            receipt: { ...initial.receipt, svgDigest },
            metrics: initial.metrics,
            rasterPreview: {
              mime: "image/png",
              width: 1,
              height: 1,
              bytes: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==",
              sha256: `sha256:${"2".repeat(64)}`,
              svgDigest,
              rendererBuildDigest: `sha256:${"3".repeat(64)}`,
            },
          },
        },
      });
    });

    render(<VectorGraphicsLab bridge={bridge} />);
    await screen.findByTestId("inert-blob-img");
    fireEvent.click(screen.getByRole("button", { name: "Import SVG" }));
    await screen.findByText("Revision 2");
    await waitFor(() => expect(vi.mocked(URL.createObjectURL)).toHaveBeenLastCalledWith(expect.objectContaining({ type: "image/png" })));
    expect(compile).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("stale-preview-badge")).toBeNull();
    expect((screen.getByRole("button", { name: "Save As Plan" }) as HTMLButtonElement).disabled).toBe(false);
  });


  it.each([
    { reason: "selection-rejected", stale: false },
    { reason: "request-timeout", stale: true },
  ])("keeps the preview only after a definite split refusal ($reason)", async ({ reason, stale }) => {
    const bridge = new MockVectorGraphicsBridge();
    const open = bridge.openScene.bind(bridge);
    vi.spyOn(bridge, "openScene").mockImplementationOnce(request => {
      bridge.scene = {
        ...bridge.scene, profile: "illustration", layout: [],
        elements: [{ type: "path", id: "split-shape", d: "M 0 0 H 5 V 5 Z M 0 8 H 5 V 13 Z", presentation: { fill: { type: "solid", color: "#101010" } } }],
      };
      return open(request);
    });
    const edit = vi.spyOn(bridge, "editScene").mockRejectedValueOnce({
      schemaVersion: 1, reasonCode: reason, message: "PRIVATE_VALUE",
    });
    render(<VectorGraphicsLab bridge={bridge} />);
    await screen.findByText("Revision 1");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Open Scene JSON" }));
    await screen.findByText("Revision 2");
    const exportButton = screen.getByRole<HTMLButtonElement>("button", { name: "Export SVG Plan" });
    await waitFor(() => expect(exportButton.disabled).toBe(false));
    const originalUrl = screen.getByTestId("inert-blob-img").getAttribute("src");
    fireEvent.click(screen.getByRole("tab", { name: /Layers/ }));
    fireEvent.click(screen.getByText("split-shape"));
    fireEvent.click(screen.getByRole("tab", { name: "Shape Inspector" }));
    fireEvent.change(screen.getByLabelText("Cut orientation"), { target: { value: "y" } });
    fireEvent.change(screen.getByLabelText("Horizontal cut (y)"), { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText("Upper path ID"), { target: { value: "split-upper" } });
    fireEvent.click(screen.getByRole("button", { name: "Split path" }));

    await screen.findByText(/The split was refused/);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0]?.[0].operations).toEqual([
      { type: "splitPath", id: "split-shape", newId: "split-upper", cutY: 5 },
    ]);
    expect(screen.getByText("Revision 2")).toBeTruthy();
    expect(screen.getByTestId("inert-blob-img").getAttribute("src")).toBe(originalUrl);
    expect(exportButton.disabled).toBe(stale);
    expect(screen.queryByText(/Last-good preview is stale/) !== null).toBe(stale);
    expect(screen.queryByText(/PRIVATE_VALUE/)).toBeNull();
  });

  it("edits a named path inside a group and preserves siblings and a rejected draft", async () => {
    const bridge = new MockVectorGraphicsBridge();
    const path = { type: "path", id: "tablet-graph", d: "M 10 10 L 30 30" } as const;
    const bezel = { type: "path", id: "tablet-bezel", d: "M 0 0 H 40 V 40 H 0 Z" } as const;
    const graphGroup = { type: "group", id: "tablet-display", children: [path] } as const;
    const tablet = { type: "group", id: "tablet", children: [bezel, graphGroup] } as const;
    const open = bridge.openScene.bind(bridge);
    vi.spyOn(bridge, "openScene").mockImplementationOnce(request => {
      bridge.scene = { ...bridge.scene, elements: [...bridge.scene.elements, tablet] };
      return open(request);
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const edit = vi.spyOn(bridge, "editScene").mockRejectedValueOnce(new Error("Rejected fixture edit"));
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");
    fireEvent.click(screen.getByRole("button", { name: "Open Scene JSON" }));
    await screen.findByText("Revision 2");
    const previousElements = bridge.scene.elements;
    fireEvent.click(screen.getByRole("tab", { name: /Layers/ }));
    fireEvent.click(screen.getByText("tablet"));
    fireEvent.click(screen.getByRole("tab", { name: "Shape Inspector" }));
    fireEvent.change(screen.getByLabelText("Group path"), { target: { value: "tablet-graph" } });
    const input = screen.getByLabelText("Group path data") as HTMLTextAreaElement;
    expect(input.value).toBe(path.d);
    const next = "M 10 10 L 30 30 M 15 15 L 25 10";
    fireEvent.change(input, { target: { value: next } });
    expect(edit).not.toHaveBeenCalled();
    const apply = screen.getByRole("button", { name: "Apply path edit" }) as HTMLButtonElement;
    fireEvent.click(apply);
    await waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(apply.closest("fieldset")?.disabled).toBe(false));
    expect(screen.getByText("Studio could not apply the path. Your draft is still here.")).toBeTruthy();
    expect(input.value).toBe(next);
    expect(bridge.scene.elements).toEqual(previousElements);

    fireEvent.click(apply);
    await screen.findByText("Revision 3");
    expect(bridge.scene.elements.slice(0, -1)).toEqual(previousElements.slice(0, -1));
    const updated = { ...tablet, children: [bezel, { ...graphGroup, children: [{ ...path, d: next }] }] };
    expect(bridge.scene.elements.at(-1)).toEqual(updated);
    expect(edit.mock.calls[1]?.[0].operations).toEqual([{ type: "updateElement", id: "tablet", element: updated }]);

    const pending = "M 20 20 L 25 21";
    fireEvent.change(input, { target: { value: pending } });
    fireEvent.click(screen.getByRole("button", { name: "Edit group JSON" }));
    const json = screen.getByLabelText("Group JSON");
    const elsewhere = "M 1 1 L 3 3";
    const revision = { ...updated, children: [bezel, { ...graphGroup, children: [{ ...path, d: elsewhere }] }] };
    fireEvent.change(json, { target: { value: JSON.stringify(revision) } });
    fireEvent.click(screen.getByRole("button", { name: "Apply group edit" }));
    await screen.findByText("Revision 4");
    expect(bridge.scene.elements.at(-1)).toEqual(revision);
    expect(input.value).toBe(pending);
    expect(screen.getByText("The path changed. Reload its data before applying another edit.")).toBeTruthy();
    expect(input.readOnly).toBe(true);
    expect(apply.disabled).toBe(true);
    fireEvent.click(apply);
    expect(edit).toHaveBeenCalledTimes(3);

    fireEvent.click(screen.getByRole("button", { name: "Reload path data" }));
    expect(input.value).toBe(elsewhere);
    fireEvent.change(input, { target: { value: pending } });
    fireEvent.click(screen.getByRole("button", { name: "Edit group JSON" }));
    const updatedBezel = { ...bezel, d: "M 0 0 H 42 V 42 H 0 Z" };
    fireEvent.change(screen.getByLabelText("Group JSON"), {
      target: { value: JSON.stringify({ ...revision, children: [updatedBezel, revision.children[1]] }) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply group edit" }));
    await screen.findByText("Revision 5");
    expect(input.value).toBe(pending);
    expect(apply.disabled).toBe(false);
    fireEvent.click(apply);
    await screen.findByText("Revision 6");
    expect(bridge.scene.elements.at(-1)).toEqual({
      ...revision, children: [updatedBezel, { ...graphGroup, children: [{ ...path, d: pending }] }],
    });
  });

  it("sends a child edit without the dense parent and can remove it again", async () => {
    const bridge = new MockVectorGraphicsBridge();
    const tablet = {
      type: "group", id: "tablet", presentation: { opacity: 0.99 },
      children: [{ type: "path", id: "graph", d: "M1 1H2V2H1Z".repeat(110_000) }],
    } as const;
    const open = bridge.openScene.bind(bridge);
    vi.spyOn(bridge, "openScene").mockImplementationOnce(request => {
      bridge.scene = { ...bridge.scene, elements: [...bridge.scene.elements, tablet] };
      return open(request);
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const edit = vi.spyOn(bridge, "editScene").mockRejectedValueOnce(new Error("Rejected fixture edit"));
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");
    fireEvent.click(screen.getByRole("button", { name: "Open Scene JSON" }));
    await screen.findByText("Revision 2");
    const previous = bridge.scene;
    fireEvent.click(screen.getByRole("tab", { name: /Layers/ }));
    fireEvent.click(screen.getByText("tablet"));
    fireEvent.click(screen.getByRole("tab", { name: "Shape Inspector" }));
    fireEvent.click(screen.getByRole("button", { name: "Add child group" }));
    const input = screen.getByLabelText<HTMLTextAreaElement>("Child group JSON");
    const child = {
      type: "group", id: "refinement",
      children: [{ type: "path", id: "stroke", d: "M 1 1 L 3 3" }],
    };
    const draft = JSON.stringify(child);
    fireEvent.change(input, { target: { value: draft } });
    const append = screen.getByRole("button", { name: "Append child group" });
    fireEvent.click(append);
    await screen.findByText("Studio could not apply the child group edit. Your draft is still here.");
    expect(input.value).toBe(draft);
    expect(bridge.scene).toEqual(previous);

    fireEvent.click(append);
    await screen.findByText("Revision 3");
    expect(JSON.parse(JSON.stringify(edit.mock.calls[1]?.[0].operations))).toEqual([
      { type: "appendChildGroup", parentGroupId: "tablet", group: child },
    ]);
    expect(edit.mock.calls[1]?.[0].expected.revision).toBe(2);
    expect(bridge.scene.elements.at(-1)).toEqual({ ...tablet, children: [...tablet.children, child] });
    expect(bridge.scene.elements.slice(0, -1)).toEqual(previous.elements.slice(0, -1));

    fireEvent.change(screen.getByLabelText("Child group to remove"), { target: { value: "refinement" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove child group" }));
    await screen.findByText("Revision 4");
    expect(edit.mock.calls[2]?.[0].operations).toEqual([
      { type: "removeChildGroup", parentGroupId: "tablet", groupId: "refinement" },
    ]);
    expect(edit.mock.calls[2]?.[0].expected.revision).toBe(3);
    expect(bridge.scene).toEqual(previous);
  });

  it("replaces a group through a validated edit and keeps the draft when the host refuses it", async () => {
    const bridge = new MockVectorGraphicsBridge();
    const path = { type: "path", id: "graph", d: "M 1 1 L 4 4" } as const;
    const tablet = { type: "group", id: "tablet", children: [path] } as const;
    const open = bridge.openScene.bind(bridge);
    vi.spyOn(bridge, "openScene").mockImplementationOnce(request => {
      bridge.scene = { ...bridge.scene, elements: [...bridge.scene.elements, tablet] };
      return open(request);
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const edit = vi.spyOn(bridge, "editScene").mockRejectedValueOnce(new Error("Rejected fixture edit"));
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");
    fireEvent.click(screen.getByRole("button", { name: "Open Scene JSON" }));
    await screen.findByText("Revision 2");
    const previousElements = bridge.scene.elements;
    fireEvent.click(screen.getByRole("tab", { name: /Layers/ }));
    fireEvent.click(screen.getByText("tablet"));
    fireEvent.click(screen.getByRole("tab", { name: "Shape Inspector" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit group JSON" }));
    const input = screen.getByLabelText<HTMLTextAreaElement>("Group JSON");
    const submit = screen.getByRole("button", { name: "Apply group edit" });
    expect(JSON.parse(input.value)).toEqual(tablet);

    const changed = { ...tablet, children: [...tablet.children, { type: "circle", id: "node", cx: 8, cy: 4, r: 2 }] };
    fireEvent.change(input, { target: { value: JSON.stringify({ ...changed, id: "different" }) } });
    fireEvent.click(submit);
    expect(screen.getByText("Keep the selected group’s ID and include at least one child.")).toBeTruthy();
    expect(edit).not.toHaveBeenCalled();

    const draft = JSON.stringify(changed);
    fireEvent.change(input, { target: { value: draft } });
    fireEvent.click(submit);
    await screen.findByText("Studio could not apply the group. Your draft is still here.");
    expect(input.value).toBe(draft);
    expect(bridge.scene.elements).toEqual(previousElements);

    fireEvent.click(submit);
    await screen.findByText("Revision 3");
    expect(bridge.scene.elements.slice(0, -1)).toEqual(previousElements.slice(0, -1));
    expect(JSON.parse(JSON.stringify(edit.mock.calls[1]?.[0].operations))).toEqual([
      { type: "updateElement", id: "tablet", element: changed },
    ]);
    expect(screen.queryByLabelText("Group JSON")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Edit group JSON" }));
    const staleInput = screen.getByLabelText<HTMLTextAreaElement>("Group JSON");
    fireEvent.change(staleInput, { target: { value: JSON.stringify(tablet) } });
    fireEvent.change(screen.getByLabelText("Group path"), { target: { value: "graph" } });
    fireEvent.change(screen.getByLabelText("Group path data"), { target: { value: "M 1 1 L 6 6" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply path edit" }));
    await screen.findByText("The group changed. Reload its JSON before applying another edit.");
    expect(staleInput.value).toBe(JSON.stringify(tablet));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Apply group edit" }).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Reload group JSON" }));
    expect(JSON.parse(staleInput.value)).toEqual({
      ...changed,
      children: [{ ...path, d: "M 1 1 L 6 6" }, changed.children[1]],
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel group edit" }));
    expect(screen.queryByLabelText("Group JSON")).toBeNull();
  });

  it("New clears the previous token binding before compiling", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);
    await screen.findByTestId("inert-blob-img");
    fireEvent.click(screen.getByRole("button", { name: "Bind Brand Tokens" }));
    await screen.findByText("Revision 2");
    expect(bridge.tokenSnapshotId).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "New Scene" }));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createdBlobUrls).toHaveLength(2));
    expect(bridge.tokenSnapshotId).toBeUndefined();
    expect(screen.queryByTestId("stale-preview-badge")).toBeNull();
    expect((screen.getByRole("button", { name: "Save As Plan" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each(["New Scene", "Open Scene JSON", "Import SVG"])("preserves the dirty scene when %s discard is declined", async action => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);
    const img = await screen.findByTestId("inert-blob-img");
    expect(bridge.dirty).toBe(true);
    const originalUrl = img.getAttribute("src");
    const callCount = bridge.calls.length;
    fireEvent.click(screen.getByRole("button", { name: action }));
    if (action === "New Scene") {
      fireEvent.click(screen.getByRole("button", { name: "Create" }));
    }
    expect(confirm).toHaveBeenCalledOnce();
    expect(bridge.calls).toHaveLength(callCount);
    expect(screen.getByText("Revision 1")).toBeTruthy();
    expect(bridge.dirty).toBe(true);
    expect(img.getAttribute("src")).toBe(originalUrl);
    expect(createdBlobUrls).toHaveLength(1);
    expect(revokedBlobUrls).toHaveLength(0);
  });

  it("compiles the adopted Open draft with its full source binding", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);
    await screen.findByTestId("inert-blob-img");
    fireEvent.click(screen.getByRole("button", { name: "Open Scene JSON" }));
    await screen.findByText("Revision 2");
    await waitFor(() => {
      expect(screen.queryByTestId("stale-preview-badge")).toBeNull();
      expect((screen.getByRole("button", { name: "Save As Plan" }) as HTMLButtonElement).disabled).toBe(false);
      expect((screen.getByRole("button", { name: "Export SVG Plan" }) as HTMLButtonElement).disabled).toBe(false);
    });
    expect(screen.queryByText(/Compile Failure/)).toBeNull();
    expect(createdBlobUrls).toHaveLength(2);
  });

  it("compiles imported SVG with its source binding", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);
    await screen.findByTestId("inert-blob-img");
    fireEvent.click(screen.getByRole("button", { name: "Import SVG" }));
    await screen.findByText("Revision 2");
    await waitFor(() => expect(createdBlobUrls).toHaveLength(2));
    expect(screen.queryByTestId("stale-preview-badge")).toBeNull();
    expect((screen.getByRole("button", { name: "Save As Plan" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("reports an unsupported SVG while preserving the current preview and export controls", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const bridge = new MockVectorGraphicsBridge();
    const importSvg = vi.spyOn(bridge, "importSvg").mockResolvedValueOnce(validateImportResponse({
      cancelled: false,
      classification: "UNSUPPORTED_IMPORT",
      reasonCodes: ["UNSUPPORTED_CONTOUR_PAIR"],
      normalizations: [],
      diagnostics: [{ code: "UNSUPPORTED_CONTOUR_PAIR", message: "private diagnostic" }],
    }));
    render(<VectorGraphicsLab bridge={bridge} />);
    const preview = await screen.findByTestId("inert-blob-img");
    const original = preview.getAttribute("src");

    fireEvent.click(screen.getByRole("button", { name: "Import SVG" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Expand the symbol before importing.");
    expect(screen.queryByText(/private diagnostic/)).toBeNull();
    expect(screen.getByText("Revision 1")).toBeTruthy();
    expect(preview.getAttribute("src")).toBe(original);
    expect((screen.getByRole("button", { name: "Export SVG Plan" }) as HTMLButtonElement).disabled).toBe(false);
    expect(createdBlobUrls).toHaveLength(1);
    expect(revokedBlobUrls).toHaveLength(0);

    await waitFor(() => expect((screen.getByRole("button", { name: "Import SVG" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Import SVG" }));
    await screen.findByText("Revision 2");
    expect(importSvg).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Expand the symbol/)).toBeNull();
  });

  it("refreshes with the token snapshot binding after Bind", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);
    await screen.findByTestId("inert-blob-img");
    fireEvent.click(screen.getByRole("button", { name: "Bind Brand Tokens" }));
    await screen.findByText("Revision 2");
    fireEvent.click(screen.getByRole("button", { name: "Compile Scene Preview" }));
    await waitFor(() => expect(createdBlobUrls).toHaveLength(2));
    expect(screen.queryByTestId("stale-preview-badge")).toBeNull();
    expect((screen.getByRole("button", { name: "Export SVG Plan" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("refreshes with the new source binding after Save Apply", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);
    await screen.findByTestId("inert-blob-img");
    fireEvent.click(screen.getByRole("button", { name: "Save As Plan" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm Save Plan" }));
    await screen.findByText("new-scene.json");
    fireEvent.click(screen.getByRole("button", { name: "Compile Scene Preview" }));
    await waitFor(() => expect(createdBlobUrls).toHaveLength(2));
    expect(screen.queryByText(/Compile Failure/)).toBeNull();
    expect((screen.getByRole("button", { name: "Export SVG Plan" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    "context-stale", "context-invalid", "stale", "digest-mismatch", "domain-failed",
    "sidecar-artifact-unavailable", "sidecar-artifact-invalid", "sidecar-crashed",
    "sidecar-protocol-invalid", "sidecar-startup-timeout", "sidecar-request-timeout",
    "sidecar-shutdown-failed", "sidecar-remote-rejected", "sidecar-busy",
    "request-busy", "request-timeout", "protocol-invalid", "cancelled",
  ])("maps the closed backend %s code after adoption without rendering backend text", async reasonCode => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);
    const img = await screen.findByTestId("inert-blob-img");
    const originalUrl = img.getAttribute("src");
    vi.spyOn(bridge, "compileScene").mockRejectedValueOnce({
      schemaVersion: 1, reasonCode, message: "PRIVATE_PATH_SENTINEL stderr executable data",
    });
    fireEvent.click(screen.getByRole("button", { name: "Open Scene JSON" }));
    await screen.findByText(`Scene operation failed (${reasonCode}):`, { exact: false });
    expect(screen.getByText("Revision 2")).toBeTruthy();
    expect(screen.getByTestId("stale-preview-badge")).toBeTruthy();
    expect(img.getAttribute("src")).toBe(originalUrl);
    expect(createdBlobUrls).toHaveLength(1);
    expect(revokedBlobUrls).toHaveLength(0);
    expect(screen.queryByText(/PRIVATE_PATH_SENTINEL/)).toBeNull();
    expect((screen.getByRole("button", { name: "Save As Plan" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Export SVG Plan" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    [{ schemaVersion: 1, reasonCode: "unknown", message: "PRIVATE_PATH_SENTINEL" }, "An unexpected error occurred"],
    [{ schemaVersion: 2, reasonCode: "context-stale", message: "PRIVATE_PATH_SENTINEL" }, "An unexpected error occurred"],
    [{ schemaVersion: 1, reasonCode: "context-stale" }, "An unexpected error occurred"],
    [{ schemaVersion: 1, reasonCode: "context-stale", message: "PRIVATE_PATH_SENTINEL", extra: true }, "An unexpected error occurred"],
    [{ schemaVersion: 1, reasonCode: "context-stale", message: 42 }, "An unexpected error occurred"],
    [Object.create({ schemaVersion: 1, reasonCode: "context-stale", message: "PRIVATE_PATH_SENTINEL" }), "An unexpected error occurred"],
    [new VectorGraphicsValidationError("Expected object for scene"), "Expected object for scene"],
    ["Descriptive frontend rejection", "Descriptive frontend rejection"],
    ["", "An unexpected error occurred"],
    [new Error(""), "An unexpected error occurred"],
    [null, "An unexpected error occurred"],
    [undefined, "An unexpected error occurred"],
  ])("keeps Open rejection bounded while preserving validator and string diagnostics (%#)", async (error, expectedText) => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);
    const img = await screen.findByTestId("inert-blob-img");
    const originalUrl = img.getAttribute("src");
    vi.spyOn(bridge, "openScene").mockRejectedValueOnce(error);
    fireEvent.click(screen.getByRole("button", { name: "Open Scene JSON" }));
    await screen.findByText(expectedText as string);
    expect(screen.getByText("Revision 1")).toBeTruthy();
    expect(img.getAttribute("src")).toBe(originalUrl);
    expect(screen.queryByText(/PRIVATE_PATH_SENTINEL/)).toBeNull();
    expect((screen.getByRole("button", { name: "Save As Plan" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("displays fixed frontend wording on local Open rejection (selection-rejected) with no data leaked", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);
    const img = await screen.findByTestId("inert-blob-img");
    const originalUrl = img.getAttribute("src");

    // Rust returns SelectionRejected for local legs: malformed JSON, valid non-Scene JSON, incompatible schema
    vi.spyOn(bridge, "openScene").mockRejectedValueOnce({
      schemaVersion: 1,
      reasonCode: "selection-rejected",
      message: "PRIVATE_PATH_SENTINEL /secret/path/user-file.json malformed or incompatible",
    });

    fireEvent.click(screen.getByRole("button", { name: "Open Scene JSON" }));

    // Fixed frontend wording from SAFE_SCENE_REASON_MESSAGES
    const alert = await screen.findByTestId("compile-error-alert");
    expect(alert.textContent).toContain(
      "Scene operation failed (selection-rejected): The selected file was rejected."
    );

    // Unchanged state: revision remains 1, preview unchanged, no secret leaked
    expect(screen.getByText("Revision 1")).toBeTruthy();
    expect(img.getAttribute("src")).toBe(originalUrl);
    expect(screen.queryByText(/PRIVATE_PATH_SENTINEL/)).toBeNull();
    expect(alert.textContent).not.toContain("PRIVATE_PATH_SENTINEL");
    expect(alert.textContent).not.toContain("/secret/path");
    expect((screen.getByRole("button", { name: "Save As Plan" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("switches navigation tabs cleanly between canvas, layers, inspector, artboard, and exchange", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");

    // Click Layers tab
    fireEvent.click(screen.getByRole("tab", { name: /Layers/ }));
    expect(await screen.findByTestId("layer-list")).toBeTruthy();

    // Click Shape Inspector tab
    fireEvent.click(screen.getByRole("tab", { name: "Shape Inspector" }));
    expect(await screen.findByTestId("shape-inspector")).toBeTruthy();

    // Click Artboard tab
    fireEvent.click(screen.getByRole("tab", { name: "Artboard & Profile" }));
    expect(await screen.findByTestId("artboard-controls")).toBeTruthy();

    // Click Exchange tab
    fireEvent.click(screen.getByRole("tab", { name: /Design Exchange/ }));
    expect(await screen.findByTestId("exchange-panel")).toBeTruthy();
  });

  it("adds, selects, moves, and deletes layers in z-order", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");
    fireEvent.click(screen.getByRole("tab", { name: /Layers/ }));

    expect(screen.getAllByTestId("layer-row")).toHaveLength(3);

    // Select layer type to add
    const typeSelect = screen.getByLabelText("New layer type");
    fireEvent.change(typeSelect, { target: { value: "circle" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Layer" }));

    // Now has 4 layers, revision incremented to 2
    await waitFor(() => {
      expect(screen.getAllByTestId("layer-row")).toHaveLength(4);
    });
    expect(await screen.findByText("Revision 2")).toBeTruthy();
    expect(screen.getByText("* Modified (Unsaved)")).toBeTruthy();

    // Stale preview warning should be visible because edit incremented revision
    expect(screen.getByTestId("stale-preview-badge")).toBeTruthy();

    // Reorder: move up
    const moveUpBtn = screen.getByRole("button", { name: "Move Layer Up" });
    fireEvent.click(moveUpBtn);
    await waitFor(() => {
      expect(screen.getByText("Revision 3")).toBeTruthy();
    });

    // Delete selected layer
    const removeBtn = screen.getByRole("button", { name: "Delete Layer" });
    fireEvent.click(removeBtn);
    await waitFor(() => {
      expect(screen.getAllByTestId("layer-row")).toHaveLength(3);
    });
    expect(screen.getByText("Revision 4")).toBeTruthy();
  });

  it("updates shape geometry and presentation in the Shape Inspector without raw JSON", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");
    fireEvent.click(screen.getByRole("tab", { name: /Layers/ }));

    // Click first layer (bg-rect)
    const firstLayer = screen.getAllByTestId("layer-row")[0]!;
    fireEvent.click(firstLayer);

    // Automatically navigated to inspector
    expect(await screen.findByTestId("shape-inspector")).toBeTruthy();
    expect(screen.getByLabelText("Rectangle Width")).toBeTruthy();

    // Change width
    const widthInput = screen.getByLabelText("Rectangle Width");
    fireEvent.change(widthInput, { target: { value: "950" } });

    await waitFor(() => {
      expect(screen.getByText("Revision 2")).toBeTruthy();
    });
    expect(bridge.scene.elements[0]).toMatchObject({ width: 950 });
  });

  it("recompiles preview and clears stale badge on compile action", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");
    fireEvent.click(screen.getByRole("tab", { name: /Layers/ }));

    // Add a layer to create an unsaved edit
    fireEvent.click(screen.getByRole("button", { name: "Add Layer" }));
    await waitFor(() => {
      expect(screen.getByText("Revision 2")).toBeTruthy();
    });

    // Verify stale badge is shown
    expect(screen.getByTestId("stale-preview-badge")).toBeTruthy();

    // Trigger recompile
    const compileBtn = screen.getByRole("button", { name: "Compile Scene Preview" });
    fireEvent.click(compileBtn);

    // Wait for compilation to complete and stale badge to disappear
    await waitFor(() => {
      expect(screen.queryByTestId("stale-preview-badge")).toBeNull();
    });
  });

  it("executes two-step Save As Plan and Apply workflow", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");

    // Initiate Save Plan
    const savePlanBtn = screen.getByRole("button", { name: "Save As Plan" });
    fireEvent.click(savePlanBtn);

    // Confirmation box appears
    expect(await screen.findByTestId("save-plan-box")).toBeTruthy();
    expect(screen.getByText(/Save to: new-scene.json/)).toBeTruthy();

    // Confirm save
    const confirmBtn = screen.getByRole("button", { name: "Confirm Save Plan" });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(screen.queryByTestId("save-plan-box")).toBeNull();
      expect(screen.getByText("Saved")).toBeTruthy();
    });
    expect(bridge.dirty).toBe(false);
  });

  it("executes two-step Export SVG Plan and Apply workflow without marking draft saved", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");

    // Make dirty first
    fireEvent.click(screen.getByRole("tab", { name: /Layers/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add Layer" }));
    await waitFor(() => {
      expect(screen.getByText("* Modified (Unsaved)")).toBeTruthy();
    });

    expect((screen.getByRole("button", { name: "Export SVG Plan" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Compile Scene Preview" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Export SVG Plan" }) as HTMLButtonElement).disabled).toBe(false));

    // Initiate Export Plan
    const exportPlanBtn = screen.getByRole("button", { name: "Export SVG Plan" });
    fireEvent.click(exportPlanBtn);

    expect(await screen.findByTestId("export-plan-box")).toBeTruthy();

    // Confirm export
    const confirmBtn = screen.getByRole("button", { name: "Confirm Export Plan" });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(screen.queryByTestId("export-plan-box")).toBeNull();
    });

    // Exporting SVG does NOT mark document saved
    expect(screen.getByText("* Modified (Unsaved)")).toBeTruthy();
  });

  it("binds brand tokens into the scene", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");

    const bindTokensBtn = screen.getByRole("button", { name: "Bind Brand Tokens" });
    fireEvent.click(bindTokensBtn);

    await waitFor(() => {
      expect(screen.getByText("Revision 2")).toBeTruthy();
    });
    expect(bridge.scene.tokenBindings?.["color.accent"]).toBe("#38bdf8");
  });

  it("orchestrates Design Exchange: create brief, import, verify, and adopt", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");
    fireEvent.click(screen.getByRole("tab", { name: /Design Exchange/ }));

    // 1. Create Brief
    const createBriefBtn = screen.getByRole("button", { name: "Create Brief Button" });
    fireEvent.click(createBriefBtn);

    await waitFor(() => {
      expect(screen.getByText(/BRIEF/)).toBeTruthy();
    });

    // 2. Import Packet
    const importBtn = screen.getByRole("button", { name: "Import Packet" });
    fireEvent.click(importBtn);

    await waitFor(() => {
      expect(screen.getByText(/CANDIDATE/)).toBeTruthy();
    });

    // 3. Verify Candidate
    const verifyBtn = screen.getByRole("button", { name: "Verify Candidate" });
    fireEvent.click(verifyBtn);

    expect(await screen.findByTestId("verification-box")).toBeTruthy();
    expect(screen.getByText(/✅ Valid/)).toBeTruthy();

    // 4. Adopt Candidate
    const adoptBtn = screen.getByRole("button", { name: "Adopt Candidate" });
    fireEvent.click(adoptBtn);

    await waitFor(() => {
      expect(screen.getByText("Revision 2")).toBeTruthy();
    });
    expect(screen.getByText("* Modified (Unsaved)")).toBeTruthy();
  });

  it("cleans up Blob URLs on unmount", async () => {
    const bridge = new MockVectorGraphicsBridge();
    const { unmount } = render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByTestId("inert-blob-img");
    expect(createdBlobUrls.length).toBeGreaterThanOrEqual(1);

    unmount();
    expect(revokedBlobUrls.length).toBeGreaterThanOrEqual(1);
  });

  it("invalidates pending save/export plans immediately when a new edit occurs", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");

    // Initiate Save Plan
    const savePlanBtn = screen.getByRole("button", { name: "Save As Plan" });
    fireEvent.click(savePlanBtn);

    expect(await screen.findByTestId("save-plan-box")).toBeTruthy();

    // Now edit the document (add layer)
    fireEvent.click(screen.getByRole("tab", { name: /Layers/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add Layer" }));

    // Pending save plan MUST be invalidated immediately so stale plan cannot be applied
    await waitFor(() => {
      expect(screen.queryByTestId("save-plan-box")).toBeNull();
      expect(screen.getByText("Revision 2")).toBeTruthy();
    });
  });

  it("rebinds source identity after applying Save Plan", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");

    // Click Save As Plan
    const savePlanBtn = screen.getByRole("button", { name: "Save As Plan" });
    fireEvent.click(savePlanBtn);

    const confirmBtn = await screen.findByRole("button", { name: "Confirm Save Plan" });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(screen.queryByTestId("save-plan-box")).toBeNull();
      expect(screen.getByText("Saved")).toBeTruthy();
      expect(screen.getByText("new-scene.json")).toBeTruthy();
    });
  });

  it("renders structured gradient, group, and symbol controls in Inspector", async () => {
    const bridge = new MockVectorGraphicsBridge();
    render(<VectorGraphicsLab bridge={bridge} />);

    await screen.findByText("Revision 1");

    // Select Layers tab and select first element
    fireEvent.click(screen.getByRole("tab", { name: /Layers/ }));
    const layerItems = screen.getAllByTestId("layer-row");
    expect(layerItems.length).toBeGreaterThan(0);
    fireEvent.click(layerItems[0]!);

    // Go to Inspector
    fireEvent.click(screen.getByRole("tab", { name: "Shape Inspector" }));
    expect(await screen.findByTestId("shape-inspector")).toBeTruthy();

    // Switch fill type to gradient
    const fillTypeSelect = screen.getByLabelText("Fill Type");
    fireEvent.change(fillTypeSelect, { target: { value: "gradient" } });

    // Gradient definition editor should appear
    expect(await screen.findByTestId("gradient-editor-fill")).toBeTruthy();

    // Add a group element to test group children editor
    fireEvent.click(screen.getByRole("tab", { name: /Layers/ }));
    const layerTypeSelect = screen.getByLabelText("New layer type");
    fireEvent.change(layerTypeSelect, { target: { value: "group" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Layer" }));

    // Select the new group element
    fireEvent.click(screen.getByRole("tab", { name: "Shape Inspector" }));
    expect(await screen.findByTestId("group-children-editor")).toBeTruthy();

    // Add child rect inside group
    const addChildBtn = screen.getByRole("button", { name: "Add child to group" });
    fireEvent.click(addChildBtn);

    await waitFor(() => {
      expect(screen.getByText(/Group Children \(1\)/)).toBeTruthy();
    });
  });

  describe("Vector Graphics Initialization Lifecycle and Error Boundaries", () => {
    it("1. displays pending loading state while initialization is unresolved", async () => {
      const bridge = new MockVectorGraphicsBridge();
      bridge.newScene = () => new Promise(() => {});
      bridge.getStatus = () => Promise.resolve(null as any);
      render(<VectorGraphicsLab bridge={bridge} />);

      expect(screen.getByText("Initializing Vector Graphics Lab…")).toBeTruthy();
      expect(screen.queryByTestId("vector-graphics-init-error")).toBeNull();
      expect(screen.queryByTestId("inert-blob-img")).toBeNull();
    });

    it("2. renders full workspace and preview upon successful initialization", async () => {
      const bridge = new MockVectorGraphicsBridge();
      render(<VectorGraphicsLab bridge={bridge} />);

      expect(await screen.findByRole("heading", { name: "Vector Graphics Lab" })).toBeTruthy();
      expect(await screen.findByTestId("inert-blob-img")).toBeTruthy();
      expect(screen.queryByTestId("vector-graphics-init-error")).toBeNull();
    });

    it("3. renders bounded native initialization failure container when newScene fails", async () => {
      const bridge = new MockVectorGraphicsBridge();
      bridge.getStatus = () => Promise.resolve(null as any);
      bridge.newScene = () => Promise.reject({
        schemaVersion: 1,
        reasonCode: "sidecar-crashed",
        message: "raw crash text that must never be echoed",
      });
      render(<VectorGraphicsLab bridge={bridge} />);

      const errorContainer = await screen.findByTestId("vector-graphics-init-error");
      expect(errorContainer).toBeTruthy();
      expect(screen.getByText(/Scene initialization failed \(sidecar-crashed\):/)).toBeTruthy();
      expect(screen.queryByText(/raw crash text/)).toBeNull();
      expect(screen.getByRole("button", { name: "Retry Initialization" })).toBeTruthy();
    });

    it("4. suppresses raw Error and raw string containing private paths, mapping to safe fallback", async () => {
      const bridge = new MockVectorGraphicsBridge();
      bridge.getStatus = () => Promise.resolve(null as any);

      // Raw Error with private path
      bridge.newScene = () => Promise.reject(new Error("/Users/private-user/private/node binary rejected with status 101"));
      const { unmount } = render(<VectorGraphicsLab bridge={bridge} />);

      const errorContainer = await screen.findByTestId("vector-graphics-init-error");
      expect(errorContainer).toBeTruthy();
      expect(screen.getByText("Vector Graphics initialization failed. Please retry or restart the application.")).toBeTruthy();
      expect(screen.queryByText(/private-user/)).toBeNull();
      expect(screen.queryByText(/\/Users\//)).toBeNull();
      expect(screen.queryByText(/private/)).toBeNull();

      unmount();

      // Raw string with private path
      const bridge2 = new MockVectorGraphicsBridge();
      bridge2.getStatus = () => Promise.resolve(null as any);
      bridge2.newScene = () => Promise.reject("/System/Library/PrivateFrameworks/leak.dylib error");
      render(<VectorGraphicsLab bridge={bridge2} />);

      const errorContainer2 = await screen.findByTestId("vector-graphics-init-error");
      expect(errorContainer2).toBeTruthy();
      expect(screen.getByText("Vector Graphics initialization failed. Please retry or restart the application.")).toBeTruthy();
      expect(screen.queryByText(/leak\.dylib/)).toBeNull();
    });

    it("5. successfully recovers workspace when retry is clicked after initial failure", async () => {
      const bridge = new MockVectorGraphicsBridge();
      bridge.getStatus = () => Promise.resolve(null as any);
      let failed = true;
      const originalNewScene = bridge.newScene.bind(bridge);
      bridge.newScene = (req) => {
        if (failed) {
          return Promise.reject({
            schemaVersion: 1,
            reasonCode: "protocol-invalid",
            message: "invalid request",
          });
        }
        return originalNewScene(req);
      };

      render(<VectorGraphicsLab bridge={bridge} />);

      await screen.findByTestId("vector-graphics-init-error");
      expect(screen.getByText(/protocol-invalid/)).toBeTruthy();

      // Now heal the failure and click Retry
      failed = false;
      fireEvent.click(screen.getByRole("button", { name: "Retry Initialization" }));

      // Workspace should recover
      expect(await screen.findByRole("heading", { name: "Vector Graphics Lab" })).toBeTruthy();
      expect(await screen.findByTestId("inert-blob-img")).toBeTruthy();
      expect(screen.queryByTestId("vector-graphics-init-error")).toBeNull();
    });
  });
});
