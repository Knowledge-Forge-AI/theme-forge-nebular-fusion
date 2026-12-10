// A Node runtime the nix-source policy (ADR 0034) admits, for tests that need a measured runtime:
// NEBULAR_TEST_NIX_NODE when set, otherwise the Node running the tests if it qualifies (CI runs the
// official 22.23.5). Tests that need one are skipped when neither qualifies.
import { NODE_RELEASE_IDENTITY, measureNixSourceRuntime } from "../../tools/node-runtime-authority.mjs";

export const hostTarget = Object.entries(NODE_RELEASE_IDENTITY.targets)
  .find(([, target]) => target.platform === process.platform && target.arch === process.arch)?.[0];

/** @returns {string | null} */
function findPolicyNode() {
  if (!hostTarget) return null;
  for (const candidate of [process.env.NEBULAR_TEST_NIX_NODE, process.execPath]) {
    if (!candidate) continue;
    try {
      measureNixSourceRuntime(candidate, hostTarget);
      return candidate;
    } catch {
      // not admitted; try the next candidate
    }
  }
  return null;
}

export const policyNode = findPolicyNode();
