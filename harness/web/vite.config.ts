import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const harnessSrc = fileURLToPath(new URL("../src", import.meta.url));

// Built files are served by the harness, so the whole app is one origin and one deploy.
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { "@harness": harnessSrc } },
  build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
  server: {
    // The dev server may read harness source (the shared sanitizer), nothing else outside web/.
    fs: { allow: [".", harnessSrc] },
    proxy: { "/api": "http://127.0.0.1:8787", "/mcp": "http://127.0.0.1:8787", "/healthz": "http://127.0.0.1:8787" },
  },
});
