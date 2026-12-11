import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: ["tests/**/*.test.ts"],
        environment: "node",
        // Every test builds its own temp-directory Discord fixture and the
        // patcher does real renames on it. Parallel files are fine (each has
        // its own mkdtemp root) but tests within a file share a fixture, so
        // they must not interleave.
        sequence: { concurrent: false },
        // Many tests start real Node processes (spawnSync) or step fake clocks
        // through minutes. On a loaded machine (the release run builds while it
        // tests) they went past the 5 s default on 2026-10-13 with correct
        // results. A real hang still fails, after 30 s.
        testTimeout: 30_000,
        hookTimeout: 30_000
    }
});
