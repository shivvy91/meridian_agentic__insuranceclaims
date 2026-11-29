import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    testTimeout: 30000,
    // Each test file gets an isolated data dir via MERIDIAN_DATA_DIR set in tests/setup.ts
    setupFiles: ["tests/setup.ts"],
    pool: "forks",
  },
});
