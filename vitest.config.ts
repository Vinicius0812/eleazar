import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Each worker can launch several Git, Node and process-tree helpers of its own.
    maxWorkers: 4,
    testTimeout: 15_000,
    coverage: {
      reporter: ["text", "html"]
    },
    include: ["tests/**/*.test.ts"]
  }
});
