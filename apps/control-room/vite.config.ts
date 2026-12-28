import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { platform } from "node:os";
import { fileURLToPath } from "node:url";
export default defineConfig({
  plugins: [react()],
  base: "./",
  server: { host: "127.0.0.1", port: 5173, strictPort: true,
    fs: { allow: [fileURLToPath(new URL(".", import.meta.url)), fileURLToPath(new URL("../../src/core/commit-message.ts", import.meta.url)),
      fileURLToPath(new URL("../../src/core/autonomy-rules.ts", import.meta.url)),
      fileURLToPath(new URL("../../src/core/control-room-host.ts", import.meta.url))] } },
  preview: { host: "127.0.0.1", port: 4173, strictPort: true },
  test: {
    environment: "jsdom",
    setupFiles: "./src/test-setup.ts",
    include: ["src/**/*.test.{ts,tsx}"],
    restoreMocks: true,
    // On Windows, one jsdom worker per core starves the long interaction tests until they time out.
    ...(platform() === "win32" ? { maxWorkers: 2 } : {}),
  },
});
