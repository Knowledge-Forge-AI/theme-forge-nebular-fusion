// @vitest-environment node
// The npm audit gate tolerates only advisories on the reviewed TODO list, and fails once a listed
// advisory is fixed or changes severity, so the list cannot outlive the advisories it names.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

import { evaluateAudit, parseTodoList, reportedAdvisories } from "../tools/ci/npm-audit-gate.mjs";

const advisory = (id, name, severity = "moderate") => ({
  source: 1, name, dependency: name, title: `${id} title`, url: `https://github.com/advisories/${id}`, severity, range: "<9.0.0",
});
const report = (vulnerabilities) => ({ auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: {} } });
const todoEntry = (id, overrides = {}) => ({
  scope: "loom-preview", id, package: "css-what", severity: "moderate", reachedThrough: "svgo > css-select > css-what",
  clearsWhen: "svgo takes css-what ^8", recorded: "2026-12-09", adr: "docs/architecture/0036.md", ...overrides,
});
const todo = (...entries) => parseTodoList({ schema: "nebular.npm-audit-todo-v1", advisories: entries });

const cssWhat = report({
  "css-what": { name: "css-what", severity: "moderate", via: [advisory("GHSA-aaaa-bbbb-cccc", "css-what")] },
  "css-select": { name: "css-select", severity: "moderate", via: ["css-what"] },
});

describe("npm audit gate", () => {
  it("passes when every reported advisory is on the TODO list", () => {
    const result = evaluateAudit({ report: cssWhat, todo: todo(todoEntry("GHSA-aaaa-bbbb-cccc")), scope: "loom-preview", npmStatus: 1 });
    expect(result.problems).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.tolerated.map(entry => entry.id)).toEqual(["GHSA-aaaa-bbbb-cccc"]);
  });

  it("fails on an advisory that is not listed", () => {
    const result = evaluateAudit({ report: cssWhat, todo: todo(), scope: "loom-preview", npmStatus: 1 });
    expect(result.passed).toBe(false);
    expect(result.problems[0]).toMatch(/GHSA-aaaa-bbbb-cccc \(css-what, moderate\) is not on the TODO list/);
  });

  it("does not let an entry in another scope tolerate an advisory", () => {
    const result = evaluateAudit({ report: cssWhat, todo: todo(todoEntry("GHSA-aaaa-bbbb-cccc", { scope: "root" })), scope: "loom-preview", npmStatus: 1 });
    expect(result.passed).toBe(false);
  });

  it("does not let an entry for another package tolerate an advisory", () => {
    const result = evaluateAudit({ report: cssWhat, todo: todo(todoEntry("GHSA-aaaa-bbbb-cccc", { package: "svgo" })), scope: "loom-preview", npmStatus: 1 });
    expect(result.passed).toBe(false);
    expect(result.problems.some(problem => /no longer reported; remove its TODO entry/.test(problem))).toBe(true);
  });

  it("fails once a listed advisory is no longer reported", () => {
    const result = evaluateAudit({ report: report({}), todo: todo(todoEntry("GHSA-aaaa-bbbb-cccc")), scope: "loom-preview", npmStatus: 0 });
    expect(result.passed).toBe(false);
    expect(result.problems).toEqual(["GHSA-aaaa-bbbb-cccc (css-what) is no longer reported; remove its TODO entry"]);
  });

  it("fails when a listed advisory's severity changes", () => {
    const raised = report({ "css-what": { name: "css-what", severity: "high", via: [advisory("GHSA-aaaa-bbbb-cccc", "css-what", "high")] } });
    const result = evaluateAudit({ report: raised, todo: todo(todoEntry("GHSA-aaaa-bbbb-cccc")), scope: "loom-preview", npmStatus: 1 });
    expect(result.passed).toBe(false);
    expect(result.problems[0]).toMatch(/is now high, but its TODO entry records moderate/);
  });

  it("fails on an audit error or a non-zero exit without advisories", () => {
    expect(evaluateAudit({ report: { error: { code: "ENOLOCK" } }, todo: [], scope: "root", npmStatus: 1 }).passed).toBe(false);
    expect(evaluateAudit({ report: report({}), todo: [], scope: "root", npmStatus: 1 }).problems).toEqual(["npm audit exited 1 without reporting an advisory"]);
    expect(evaluateAudit({ report: report({}), todo: [], scope: "root", npmStatus: 0 }).passed).toBe(true);
  });

  it("collects advisories only from advisory objects, not dependent package names", () => {
    expect(reportedAdvisories(cssWhat).map(entry => `${entry.id} ${entry.package}`)).toEqual(["GHSA-aaaa-bbbb-cccc css-what"]);
  });

  it("rejects TODO entries without a reason to clear them or with unknown fields", () => {
    expect(() => todo(todoEntry("GHSA-aaaa-bbbb-cccc", { clearsWhen: " " }))).toThrow(/empty clearsWhen/);
    expect(() => todo({ ...todoEntry("GHSA-aaaa-bbbb-cccc"), waived: "yes" })).toThrow(/exactly the fields/);
    expect(() => todo(todoEntry("GHSA-aaaa-bbbb-cccc"), todoEntry("GHSA-aaaa-bbbb-cccc"))).toThrow(/listed twice/);
    expect(() => parseTodoList({ schema: "other", advisories: [] })).toThrow(/schema/);
  });

  it("keeps the committed TODO list valid", () => {
    const committed = parseTodoList(JSON.parse(readFileSync(new URL("../tools/ci/npm-audit-todo.json", import.meta.url), "utf8")));
    for (const entry of committed) expect(readFileSync(new URL(`../${entry.adr}`, import.meta.url), "utf8")).toContain(entry.id);
  });
});
