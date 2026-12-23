import { resolve } from "path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { vanillaExtractPlugin } from "@vanilla-extract/vite-plugin";
import pkg from "./package.json" with { type: "json" };

export default defineConfig({
  appType: "custom",
  plugins: [vanillaExtractPlugin(), react()],
  build: {
    lib: {
      entry: resolve(import.meta.dirname, "src/index.ts"),
      name: "folds",
      fileName: "index",
      cssFileName: "style",
      formats: ["es"],
    },
    minify: false,
    outDir: "dist",
    sourcemap: false,
    copyPublicDir: false,
    rollupOptions: {
      external: [...Object.keys(pkg.peerDependencies), "react/jsx-runtime"],
    },
  },
});
