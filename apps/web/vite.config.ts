import { defineConfig } from "vite";
export default defineConfig({
  publicDir: false,
  build: {
    // Open tabs may still reference a previous build's lazy chunks.
    emptyOutDir: false,
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      onwarn(warning, warn) {
        // This is a client-only SPA; dependency RSC directives have no runtime role.
        if (warning.code === "MODULE_LEVEL_DIRECTIVE") return;
        warn(warning);
      },
    },
  },
});
