import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = "http://127.0.0.1:3000";
export default defineConfig({
  plugins: [react(), tailwind()],
  server: { strictPort: true, proxy: { "/api": api, "/health": api } },
});
