import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In development the API runs on pd serve (port 4321); Vite proxies /api to it.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: { "/api": { target: "http://localhost:4321", headers: { host: "localhost:4321" } } },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    // phone.html is the one page a phone opens to send a redacted ID; pd serve hands it out on its own port.
    rollupOptions: { input: { main: "index.html", phone: "phone.html" } },
  },
});
