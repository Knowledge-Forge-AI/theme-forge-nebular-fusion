// @vitest-environment node
// A Tauri build started from src-tauri/ must not adopt a prepared resource directory as its frontend.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");
const ignored = new Set(read("src-tauri/.taurignore").split("\n").map((line) => line.trim())
  .filter((line) => line && !line.startsWith("#")));

describe("src-tauri/.taurignore", () => {
  it("hides every bundled resource directory and build output from the frontend lookup", () => {
    const config = JSON.parse(read("src-tauri/tauri.conf.json"));
    const resources = config.bundle.resources.map((glob) => {
      const match = /^([a-z0-9-]+)\/\*\*\/\*$/.exec(glob);
      expect(match, glob).not.toBeNull();
      return `${match[1]}/`;
    });
    for (const entry of [...resources, "binaries/", "gen/", "target/"]) expect(ignored, entry).toContain(entry);
  });

  it("lists only directories, so no frontend source below src-tauri is hidden", () => {
    for (const entry of ignored) expect(entry, entry).toMatch(/^[a-z0-9-]+\/$/);
  });
});
