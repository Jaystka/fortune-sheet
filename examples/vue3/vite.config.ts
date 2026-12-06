import { defineConfig, loadEnv } from "vite";
import vue from "@vitejs/plugin-vue";
import { hostApi } from "./server/host-api";

// `hostApi` meniru backend aplikasi host Anda (dev server saja). Di produksi, endpoint yang sama ada di backend Anda.
export default defineConfig(({ mode }) => ({
  plugins: [vue(), hostApi(loadEnv(mode, process.cwd(), ""))],
  server: { port: 5174 },
}));
