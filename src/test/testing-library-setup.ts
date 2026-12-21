import { configure } from "@testing-library/react";

// Testing Library's default 1 s wait for findBy*/waitFor is shorter than a
// render can take when the whole suite runs in parallel. Raise it for every
// test; per-test timeouts (testTimeout, explicit { timeout }) still apply.
configure({ asyncUtilTimeout: 5_000 });
