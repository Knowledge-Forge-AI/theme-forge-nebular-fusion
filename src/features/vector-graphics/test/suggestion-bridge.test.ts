import { expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { TauriVectorGraphicsBridge, VectorGraphicsValidationError } from "../vector-graphics-bridge";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const request = {
  expected: { sessionId: "scene", revision: 3, draftInputDigest: "sha256:current" },
  pathId: "compound",
};
const empty = { available: 0, candidates: [] };
const reply = { pathId: "compound", horizontal: empty, vertical: {
  available: 1, candidates: [{ coordinate: 14, range: [10, 19], beforeContours: 1, afterContours: 1 }],
} };

it("invokes only the scoped suggestion command with the scene binding and path ID", async () => {
  vi.mocked(invoke).mockResolvedValueOnce(reply);
  await expect(new TauriVectorGraphicsBridge().suggestPathSplits(request)).resolves.toEqual(reply);
  expect(invoke).toHaveBeenLastCalledWith("studio_scene_suggest_path_splits", { request });
});

it.each([
  { ...reply, pathId: "other" },
  { ...reply, svg: "<svg/>" },
  { ...reply, vertical: { available: 1, candidates: [] } },
  { ...reply, vertical: { available: 1, candidates: [
    { ...reply.vertical.candidates[0], coordinate: 15 },
  ] } },
  { ...reply, vertical: { available: 1, candidates: [
    { coordinate: 20, range: [5, 10], beforeContours: 1, afterContours: 1 },
  ] } },
])("refuses malformed or out-of-scope native suggestion output %#", async malformed => {
  vi.mocked(invoke).mockResolvedValueOnce(malformed);
  await expect(new TauriVectorGraphicsBridge().suggestPathSplits(request)).rejects.toBeInstanceOf(VectorGraphicsValidationError);
});
