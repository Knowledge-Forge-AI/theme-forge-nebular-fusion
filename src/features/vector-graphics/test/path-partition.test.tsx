// @vitest-environment jsdom
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ShapeInspector } from "../components/ShapeInspector";
import type { PathElement, ScenePathSuggestions } from "../types";

const path: PathElement = {
  type: "path", id: "compound", d: "M0 0H9V10H0Z M20 0H29V10H20Z",
  presentation: { fill: { type: "solid", color: "#101010" } },
};

it("sends a bounded split and preserves inputs on native refusal", async () => {
  const onSplitPath = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  render(<ShapeInspector element={path} onChange={vi.fn()}
    onSplitPath={onSplitPath} />);
  const cut = screen.getByLabelText("Vertical cut (x)") as HTMLInputElement;
  const id = screen.getByLabelText("Left path ID") as HTMLInputElement;
  const split = screen.getByRole("button", { name: "Split path" }) as HTMLButtonElement;
  expect(split.disabled).toBe(true);
  fireEvent.change(cut, { target: { value: "15.5" } });
  fireEvent.change(id, { target: { value: "left-piece" } });
  expect(split.disabled).toBe(true);
  fireEvent.change(cut, { target: { value: "15" } });
  fireEvent.click(split);
  expect((await screen.findByRole("alert")).textContent).toContain("The split was refused");
  expect(onSplitPath).toHaveBeenCalledWith({ type: "splitPath", id: "compound", newId: "left-piece", cutX: 15 });
  expect(cut.value).toBe("15");
  expect(id.value).toBe("left-piece");
  fireEvent.click(split);
  await waitFor(() => expect(cut.value).toBe(""));
  expect(id.value).toBe("");
});

it("hides the split control for a transformed path", () => {
  render(<ShapeInspector element={{...path, transform: [{ type: "translate", x: 3 }]}}
    onChange={vi.fn()} onSplitPath={vi.fn()} />);
  expect(screen.queryByRole("button", { name: "Split path" })).toBeNull();
});


it("sends only the horizontal cut after switching orientation", async () => {
  const onSplitPath = vi.fn().mockResolvedValue(true);
  render(<ShapeInspector element={path} onChange={vi.fn()}
    onSplitPath={onSplitPath} />);
  fireEvent.change(screen.getByLabelText("Cut orientation"), { target: { value: "y" } });
  fireEvent.change(screen.getByLabelText("Horizontal cut (y)"), { target: { value: "-4" } });
  fireEvent.change(screen.getByLabelText("Upper path ID"), { target: { value: "upper-piece" } });
  fireEvent.click(screen.getByRole("button", { name: "Split path" }));
  await waitFor(() => expect(onSplitPath).toHaveBeenCalledWith({
    type: "splitPath", id: "compound", newId: "upper-piece", cutY: -4,
  }));
  expect(onSplitPath).toHaveBeenCalledTimes(1);
});

const suggestions: ScenePathSuggestions = {
  pathId: "compound",
  vertical: { available: 1, candidates: [{ coordinate: 14, range: [10, 19], beforeContours: 1, afterContours: 1 }] },
  horizontal: { available: 0, candidates: [] },
};

it("fills the selected coordinate without applying and forgets it on a new revision", async () => {
  const onSplitPath = vi.fn().mockResolvedValue(true);
  const onSuggestPathSplits = vi.fn().mockResolvedValue(suggestions);
  const props = { element: path, onChange: vi.fn(), onReplaceGroup: vi.fn(), onEditChildGroup: vi.fn(),
    onSplitPath, onSuggestPathSplits };
  const view = render(<ShapeInspector {...props} suggestionBasis="revision-1" />);
  fireEvent.click(screen.getByRole("button", { name: "Find cut suggestions" }));
  const pick = await screen.findByRole("button", { name: "Use cut 14" });
  expect(onSuggestPathSplits).toHaveBeenCalledWith("compound");
  fireEvent.click(pick);
  const cut = screen.getByLabelText("Vertical cut (x)") as HTMLInputElement;
  expect(cut.value).toBe("14");
  expect(onSplitPath).not.toHaveBeenCalled();
  view.rerender(<ShapeInspector {...props} suggestionBasis="revision-2" />);
  expect(cut.value).toBe("");
  expect(screen.queryByRole("button", { name: "Use cut 14" })).toBeNull();
  fireEvent.change(cut, { target: { value: "15" } });
  fireEvent.change(screen.getByLabelText("Left path ID"), { target: { value: "left-piece" } });
  view.rerender(<ShapeInspector {...props} suggestionBasis="revision-3" />);
  expect(cut.value).toBe("15");
  fireEvent.click(screen.getByRole("button", { name: "Split path" }));
  await waitFor(() => expect(onSplitPath).toHaveBeenCalledWith(
    { type: "splitPath", id: "compound", newId: "left-piece", cutX: 15 },
  ));
});

it("does not display a reply that settles after a revision change", async () => {
  let complete!: (result: ScenePathSuggestions) => void;
  const onSuggestPathSplits = vi.fn(() => new Promise<ScenePathSuggestions>(resolve => { complete = resolve; }));
  const props = { element: path, onChange: vi.fn(), onReplaceGroup: vi.fn(), onEditChildGroup: vi.fn(),
    onSplitPath: vi.fn(), onSuggestPathSplits };
  const view = render(<ShapeInspector {...props} suggestionBasis="before-edit" />);
  const query = screen.getByRole("button", { name: "Find cut suggestions" });
  fireEvent.click(query);
  view.rerender(<ShapeInspector {...props} suggestionBasis="after-edit" />);
  fireEvent.click(query);
  expect(onSuggestPathSplits).toHaveBeenCalledTimes(1);
  await act(async () => { complete(suggestions); });
  expect(screen.queryByRole("button", { name: "Use cut 14" })).toBeNull();
  expect((query as HTMLButtonElement).disabled).toBe(false);
  expect(screen.getByRole("status").textContent).toBe("The scene changed. Find cut suggestions again.");
});

it("reports zero gaps for the selected direction and keeps manual entry available", async () => {
  render(<ShapeInspector element={path} onChange={vi.fn()} onReplaceGroup={vi.fn()}
    onEditChildGroup={vi.fn()} onSplitPath={vi.fn()}
    onSuggestPathSplits={vi.fn().mockResolvedValue(suggestions)} suggestionBasis="current" />);
  fireEvent.change(screen.getByLabelText("Cut orientation"), { target: { value: "y" } });
  fireEvent.click(screen.getByRole("button", { name: "Find cut suggestions" }));
  await screen.findByText("No gaps for this direction.");
  expect(screen.queryByRole("button", { name: "Use cut 14" })).toBeNull();
  expect((screen.getByLabelText("Horizontal cut (y)") as HTMLInputElement).disabled).toBe(false);
});

it("preserves the last suggestions after a refused lookup and clears the chosen cut when the axis changes", async () => {
  const onSuggestPathSplits = vi.fn().mockResolvedValueOnce(suggestions).mockRejectedValueOnce({ schemaVersion: 1, reasonCode: "request-busy", message: "worker busy" });
  render(<ShapeInspector element={path} onChange={vi.fn()} onReplaceGroup={vi.fn()}
    onEditChildGroup={vi.fn()} onSplitPath={vi.fn()}
    onSuggestPathSplits={onSuggestPathSplits} suggestionBasis="current" />);
  const find = screen.getByRole("button", { name: "Find cut suggestions" });
  fireEvent.click(find);
  fireEvent.click(await screen.findByRole("button", { name: "Use cut 14" }));
  expect((screen.getByLabelText("Vertical cut (x)") as HTMLInputElement).value).toBe("14");
  fireEvent.click(find);
  await screen.findByText("The scene worker is busy. Try again when the current operation finishes.");
  expect(screen.getByRole("button", { name: "Use cut 14" })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Cut orientation"), { target: { value: "y" } });
  expect((screen.getByLabelText("Horizontal cut (y)") as HTMLInputElement).value).toBe("");
});


it("reports an unavailable worker without exposing native text and leaves manual splitting usable", async () => {
  const onSuggestPathSplits = vi.fn().mockRejectedValue({
    schemaVersion: 1, reasonCode: "sidecar-artifact-unavailable", message: "private diagnostic",
  });
  const onSplitPath = vi.fn().mockResolvedValue(true);
  render(<ShapeInspector element={path} onChange={vi.fn()} onReplaceGroup={vi.fn()}
    onEditChildGroup={vi.fn()} onSplitPath={onSplitPath}
    onSuggestPathSplits={onSuggestPathSplits} suggestionBasis="current" />);
  fireEvent.click(screen.getByRole("button", { name: "Find cut suggestions" }));
  await screen.findByText("Cut suggestions are unavailable. You can still enter a cut manually.");
  expect(screen.queryByText("private diagnostic")).toBeNull();
  fireEvent.change(screen.getByLabelText("Vertical cut (x)"), { target: { value: "15" } });
  fireEvent.change(screen.getByLabelText("Left path ID"), { target: { value: "left-piece" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Split path" })); });
  expect(onSplitPath).toHaveBeenCalledWith({
    type: "splitPath", id: "compound", newId: "left-piece", cutX: 15,
  });
  expect((screen.getByLabelText("Vertical cut (x)") as HTMLInputElement).value).toBe("");
});


it.each([
  ["stale", { schemaVersion: 1, reasonCode: "stale" }, "The scene changed. Find cut suggestions again."],
  ["context stale", { schemaVersion: 1, reasonCode: "context-stale" }, "The scene changed. Find cut suggestions again."],
  ["untyped failure", new Error("private diagnostic"), "Cut suggestions are unavailable. You can still enter a cut manually."],
  ["empty reply", null, "Cut suggestions are unavailable. You can still enter a cut manually."],
] as const)("shows fixed feedback for %s while retaining same-basis results", async (_, failure, message) => {
  const onSuggestPathSplits = vi.fn().mockResolvedValueOnce(suggestions);
  if (failure === null) onSuggestPathSplits.mockResolvedValueOnce(null);
  else onSuggestPathSplits.mockRejectedValueOnce(failure);
  render(<ShapeInspector element={path} onChange={vi.fn()} onReplaceGroup={vi.fn()}
    onEditChildGroup={vi.fn()} onSplitPath={vi.fn()}
    onSuggestPathSplits={onSuggestPathSplits} suggestionBasis="current" />);
  const find = screen.getByRole("button", { name: "Find cut suggestions" });
  fireEvent.click(find);
  await screen.findByRole("button", { name: "Use cut 14" });
  fireEvent.click(find);
  await screen.findByText(message);
  expect(screen.getByRole("button", { name: "Use cut 14" })).toBeTruthy();
  expect(screen.queryByText("private diagnostic")).toBeNull();
});
