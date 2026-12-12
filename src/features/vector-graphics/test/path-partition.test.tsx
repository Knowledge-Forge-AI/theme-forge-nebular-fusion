// @vitest-environment jsdom
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ShapeInspector } from "../components/ShapeInspector";
import type { PathElement } from "../types";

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
