import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

const root = path.resolve(__dirname, "../..");

// The editor reuses the FortuneSheet packages straight from this repository's sources.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@engine": path.join(root, "apps/server/src/shared"),
      "@fortune-sheet/core": path.join(root, "packages/core/src"),
      "@fortune-sheet/react": path.join(root, "packages/react/src"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://localhost:3000", changeOrigin: false },
      "/ws": { target: "ws://localhost:3000", ws: true, changeOrigin: false },
    },
  },
  build: { outDir: "dist", sourcemap: false, chunkSizeWarningLimit: 3000 },
});
