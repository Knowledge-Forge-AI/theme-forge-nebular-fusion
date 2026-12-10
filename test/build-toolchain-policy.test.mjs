// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  admitRustToolchain,
  LOCKED_RUST_VERSION,
  admitRustTool,
  declaredRustVersion,
  tauriCliCommand,
} from "../tools/build-toolchain-policy.mjs";

const repository = resolve(fileURLToPath(new URL("..", import.meta.url)));
let root;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "nebular-toolchain-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("Rust toolchain admission", () => {
  it("reads the crate's declared rust-version", () => {
    expect(declaredRustVersion(repository)).toBe(LOCKED_RUST_VERSION);
    mkdirSync(join(root, "src-tauri"));
    writeFileSync(join(root, "src-tauri/Cargo.toml"), '[package]\nname = "x"\nrust-version = "1.98"\n');
    expect(() => declaredRustVersion(root)).toThrow(/MAJOR.MINOR.PATCH/);
  });

  it("requires the locked version outside nix-source", () => {
    for (const mode of [null, "portable-source"]) {
      expect(admitRustTool({ tool: "rustc", output: "rustc 1.98.0 (abc 2026-09-01)\n", mode, rustVersion: "1.98.0" })).toBe("1.98.0");
      expect(() => admitRustTool({ tool: "rustc", output: "rustc 1.99.1 (abc 2026-11-01)\n", mode, rustVersion: "1.98.0" }))
        .toThrow(/locked product-local environment/);
      expect(() => admitRustTool({ tool: "cargo", output: "cargo 1.97.0 (abc)\n", mode, rustVersion: "1.98.0" }))
        .toThrow(/cargo 1.98.0 is required/);
    }
  });

  it("admits nix-source toolchains at or above rust-version", () => {
    const nix = (tool, output) => admitRustTool({ tool, output, mode: "nix-source", rustVersion: "1.98.0" });
    expect(nix("rustc", "rustc 1.98.0 (abc 2026-09-01)\n")).toBe("1.98.0");
    expect(nix("rustc", "rustc 1.99.1 (abc 2026-11-01) (built from a source tarball)\n")).toBe("1.99.1");
    expect(nix("cargo", "cargo 2.0.0\n")).toBe("2.0.0");
    for (const output of ["rustc 1.97.9 (abc)\n", "rustc 1.99 (abc)\n", "cargo 1.99.1\n", "rustc 1.99.1-nightly\n", ""]) {
      expect(() => nix("rustc", output), output).toThrow(/1.98.0 or later/);
    }
  });
});

describe("Tauri CLI selection", () => {
  const probeOf = (stdout, status = 0) => () => ({ status, stdout });
  const executable = (name) => {
    const path = join(root, name);
    writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return path;
  };

  it("uses the npm-pinned CLI by default", () => {
    for (const mode of [null, "portable-source", "nix-source"]) {
      expect(tauriCliCommand({ root: "/r", mode, external: undefined, nodePath: "/node", probe: probeOf("") }))
        .toEqual({ program: "/node", args: ["/r/node_modules/@tauri-apps/cli/tauri.js"], external: false });
    }
  });

  it("admits an external Tauri 2 CLI only for nix-source", () => {
    const cli = executable("cargo-tauri");
    expect(tauriCliCommand({ root, mode: "nix-source", external: cli, nodePath: "/node", probe: probeOf("tauri-cli 2.12.6\n") }))
      .toEqual({ program: cli, args: [], external: true });
    for (const mode of [null, "portable-source"]) {
      expect(() => tauriCliCommand({ root, mode, external: cli, nodePath: "/node", probe: probeOf("tauri-cli 2.12.6\n") }))
        .toThrow(/only for nix-source/);
    }
  });

  it("refuses an external CLI that is not an executable Tauri 2 CLI", () => {
    const cli = executable("cargo-tauri");
    const nix = (external, probe) => () => tauriCliCommand({ root, mode: "nix-source", external, nodePath: "/node", probe });
    expect(nix("cargo-tauri", probeOf("tauri-cli 2.12.6\n"))).toThrow(/absolute path/);
    expect(nix(join(root, "missing"), probeOf("tauri-cli 2.12.6\n"))).toThrow();
    expect(nix(root, probeOf("tauri-cli 2.12.6\n"))).toThrow(/regular file/);
    const plain = join(root, "plain");
    writeFileSync(plain, "", { mode: 0o644 });
    expect(nix(plain, probeOf("tauri-cli 2.12.6\n"))).toThrow();
    expect(nix(cli, probeOf("tauri-cli 1.6.3\n"))).toThrow(/Tauri 2 CLI/);
    expect(nix(cli, probeOf("tauri-cli 3.0.0\n"))).toThrow(/Tauri 2 CLI/);
    expect(nix(cli, probeOf("tauri-cli 2.12.6\n", 1))).toThrow(/Tauri 2 CLI/);
    expect(nix(cli, probeOf("something else\n"))).toThrow(/Tauri 2 CLI/);
  });
});

describe("Rust toolchain admission for a build", () => {
  const versions = (outputs) => (program) => outputs[program] ?? { status: 1, stdout: "" };
  const programs = { rustc: "/nix/rustc", cargo: "/nix/cargo" };

  it("admits both tools and refuses either one failing", () => {
    const ok = { "/nix/rustc": { status: 0, stdout: "rustc 1.99.1 (x 2026-11-01)\n" }, "/nix/cargo": { status: 0, stdout: "cargo 1.99.1 (y)\n" } };
    expect(admitRustToolchain({ programs, mode: "nix-source", rustVersion: "1.98.0", version: versions(ok) }))
      .toEqual({ rustc: "1.99.1", cargo: "1.99.1" });
    expect(() => admitRustToolchain({ programs, mode: "portable-source", rustVersion: "1.98.0", version: versions(ok) }))
      .toThrow(/locked product-local environment/);
    expect(() => admitRustToolchain({ programs, mode: "nix-source", rustVersion: "1.98.0",
      version: versions({ ...ok, "/nix/cargo": { status: 0, stdout: "cargo 1.97.0\n" } }) })).toThrow(/cargo 1.98.0 or later/);
    expect(() => admitRustToolchain({ programs, mode: "nix-source", rustVersion: "1.98.0",
      version: versions({ "/nix/rustc": ok["/nix/rustc"] }) })).toThrow(/cargo --version failed/);
  });
});
