// @ts-check
// Gates an `npm audit --json` report against the reviewed TODO list of advisories that have no
// upstream fix yet. Every other advisory fails, and so does a TODO entry whose advisory is no
// longer reported or whose severity changed, so the list can only shrink to what is still true.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const NPM_AUDIT_TODO_SCHEMA = "nebular.npm-audit-todo-v1";
const DEFAULT_TODO = resolve(dirname(fileURLToPath(import.meta.url)), "npm-audit-todo.json");
const SEVERITIES = new Set(["info", "low", "moderate", "high", "critical"]);
const TODO_FIELDS = ["scope", "id", "package", "severity", "reachedThrough", "clearsWhen", "recorded", "adr"];

/**
 * @typedef {{ scope: string, id: string, package: string, severity: string, reachedThrough: string,
 *   clearsWhen: string, recorded: string, adr: string }} TodoAdvisory
 * @typedef {{ id: string, package: string, severity: string, title: string, url: string }} ReportedAdvisory
 */

/** @param {unknown} value @returns {TodoAdvisory[]} */
export function parseTodoList(value) {
  const list = /** @type {{ schema?: unknown, advisories?: unknown }} */ (value);
  if (!list || typeof list !== "object" || list.schema !== NPM_AUDIT_TODO_SCHEMA || !Array.isArray(list.advisories)) {
    throw new Error(`npm audit TODO list must have schema ${NPM_AUDIT_TODO_SCHEMA} and an advisories array`);
  }
  const seen = new Set();
  return list.advisories.map((entry, index) => {
    if (!entry || typeof entry !== "object") throw new Error(`TODO advisory ${index} is not an object`);
    const keys = Object.keys(entry).sort();
    if (keys.join() !== [...TODO_FIELDS].sort().join()) {
      throw new Error(`TODO advisory ${index} must have exactly the fields ${TODO_FIELDS.join(", ")}`);
    }
    for (const field of TODO_FIELDS) {
      if (typeof entry[field] !== "string" || entry[field].trim() === "") throw new Error(`TODO advisory ${index} has an empty ${field}`);
    }
    if (!SEVERITIES.has(entry.severity)) throw new Error(`TODO advisory ${index} has unknown severity ${entry.severity}`);
    const key = `${entry.scope}\0${entry.id}\0${entry.package}`;
    if (seen.has(key)) throw new Error(`TODO advisory ${entry.id} for ${entry.package} is listed twice in scope ${entry.scope}`);
    seen.add(key);
    return /** @type {TodoAdvisory} */ (entry);
  });
}

/** @param {string} url @param {unknown} source */
function advisoryId(url, source) {
  const ghsa = /\/(GHSA(?:-[0-9a-z]{4}){3})$/i.exec(url);
  if (ghsa) return ghsa[1];
  if (source !== undefined && source !== null) return `npm-${source}`;
  throw new Error(`advisory has neither a GHSA URL nor a source id: ${url}`);
}

/** @param {unknown} value @returns {ReportedAdvisory[]} */
export function reportedAdvisories(value) {
  const report = /** @type {{ error?: unknown, auditReportVersion?: unknown, vulnerabilities?: unknown }} */ (value);
  if (!report || typeof report !== "object") throw new Error("npm audit report is not a JSON object");
  if (report.error) throw new Error(`npm audit reported an error: ${JSON.stringify(report.error)}`);
  if (report.auditReportVersion !== 2 || !report.vulnerabilities || typeof report.vulnerabilities !== "object") {
    throw new Error("npm audit report is not auditReportVersion 2 with a vulnerabilities object");
  }
  /** @type {Map<string, ReportedAdvisory>} */
  const found = new Map();
  for (const vulnerability of Object.values(report.vulnerabilities)) {
    for (const via of vulnerability.via ?? []) {
      if (typeof via === "string") continue; // a dependent package; its advisory appears under that package
      const advisory = {
        id: advisoryId(String(via.url ?? ""), via.source),
        package: String(via.name),
        severity: String(via.severity),
        title: String(via.title ?? ""),
        url: String(via.url ?? ""),
      };
      found.set(`${advisory.id}\0${advisory.package}`, advisory);
    }
  }
  return [...found.values()];
}

/**
 * @param {{ report: unknown, todo: TodoAdvisory[], scope: string, npmStatus: number }} input
 * @returns {{ passed: boolean, tolerated: ReportedAdvisory[], problems: string[] }}
 */
export function evaluateAudit({ report, todo, scope, npmStatus }) {
  const problems = [];
  let advisories = [];
  try {
    advisories = reportedAdvisories(report);
  } catch (error) {
    return { passed: false, tolerated: [], problems: [error instanceof Error ? error.message : String(error)] };
  }
  const listed = todo.filter(entry => entry.scope === scope);
  const tolerated = [];
  for (const advisory of advisories) {
    const entry = listed.find(candidate => candidate.id === advisory.id && candidate.package === advisory.package);
    if (!entry) {
      problems.push(`${advisory.id} (${advisory.package}, ${advisory.severity}) is not on the TODO list: update the dependency, or list it only if no released version fixes it: ${advisory.url}`);
    } else if (entry.severity !== advisory.severity) {
      problems.push(`${advisory.id} (${advisory.package}) is now ${advisory.severity}, but its TODO entry records ${entry.severity}; review it again`);
    } else {
      tolerated.push(advisory);
    }
  }
  for (const entry of listed) {
    if (!advisories.some(advisory => advisory.id === entry.id && advisory.package === entry.package)) {
      problems.push(`${entry.id} (${entry.package}) is no longer reported; remove its TODO entry`);
    }
  }
  if (npmStatus !== 0 && advisories.length === 0) problems.push(`npm audit exited ${npmStatus} without reporting an advisory`);
  return { passed: problems.length === 0, tolerated, problems };
}

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!["--report", "--scope", "--npm-status", "--todo"].includes(flag) || value === undefined) {
      throw new Error("usage: npm-audit-gate.mjs --report <npm-audit.json> --scope <scope> --npm-status <exit> [--todo <file>]");
    }
    args[flag.slice(2)] = value;
  }
  if (!args.report || !args.scope || !/^\d+$/.test(args["npm-status"] ?? "")) {
    throw new Error("--report, --scope and a numeric --npm-status are required");
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const todo = parseTodoList(JSON.parse(readFileSync(args.todo ?? DEFAULT_TODO, "utf8")));
  const report = JSON.parse(readFileSync(args.report, "utf8"));
  if (report && report.metadata) console.log(JSON.stringify(report.metadata.vulnerabilities));
  const result = evaluateAudit({ report, todo, scope: args.scope, npmStatus: Number(args["npm-status"]) });
  for (const advisory of result.tolerated) console.log(`TODO (no upstream fix): ${advisory.id} ${advisory.package} ${advisory.severity} ${advisory.title}`);
  for (const problem of result.problems) console.error(`npm audit gate: ${problem}`);
  console.log(`npm audit gate (${args.scope}): ${result.passed ? "pass" : "fail"}`);
  process.exitCode = result.passed ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`npm audit gate: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
