import { sentryVitePlugin } from "@sentry/vite-plugin";
import { visualizer } from "rollup-plugin-visualizer";
import path from "path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import {
  createPolyLinkBuildGuardPlugin,
  createPreviewMapGuardPlugin,
  rewriteSentrySource,
} from "./build/polyLinkBuild";

// vite.config.ts lives in Client/, so __dirname is the Client workspace root.
const clientRoot = __dirname;
// The git repository (and npm workspace root) is the parent directory.
const repoRoot = path.resolve(clientRoot, "..");

// Upload settings are intentionally read from the standard Sentry environment
// variables. When they are left empty the Sentry plugin skips release creation
// and map upload entirely (it only logs a warning); the build still produces
// the site and both reports, and no request reaches a Sentry receiver.
const sentryRelease = process.env.SENTRY_RELEASE?.trim() || undefined;
const sentryAuthToken = process.env.SENTRY_AUTH_TOKEN?.trim() || undefined;
const sentryUrl = process.env.SENTRY_URL?.trim() || undefined;
const sentryOrg = process.env.SENTRY_ORG?.trim() || "polylink";
const sentryProject =
  process.env.SENTRY_PROJECT?.trim() || "frontend-polylink";

export default defineConfig({
  // Expose the build release to the application SDK as well; the Sentry
  // bundler plugin additionally injects window.SENTRY_RELEASE.
  define: {
    __POLYLINK_BUILD_RELEASE__: JSON.stringify(sentryRelease ?? ""),
  },
  plugins: [
    react(),
    // Makes `npm run preview` answer 404 for any *.map URL instead of the
    // SPA index.html fallback, while keeping client routes served.
    createPreviewMapGuardPlugin(),
    // Owns the public dist/stats.html (paths + byte counts only), the
    // maintainer module detail under Client/reports, and moves every source
    // map out of Client/dist after the Sentry plugin has uploaded them.
    createPolyLinkBuildGuardPlugin({
      clientRoot,
      repoRoot,
      release: sentryRelease ?? "",
    }),
    // Full interactive treemap for maintainers only: written outside the
    // published Client/dist directory. `open: false` keeps headless/CI builds
    // deterministic and fast; the file can be opened directly.
    visualizer({
      open: false,
      filename: path.join(clientRoot, "stats.html"),
      template: "treemap",
      gzipSize: true,
      brotliSize: false,
    }),
    sentryVitePlugin({
      org: sentryOrg,
      project: sentryProject,
      authToken: sentryAuthToken,
      url: sentryUrl,
      // The plugin's own telemetry must never contact a receiver or slow CI.
      telemetry: false,
      // A repeated build with the same SENTRY_RELEASE (e.g. the two-round
      // line-shift drill) must keep attaching artifacts to one release and
      // must not finalize it between rounds.
      release: {
        name: sentryRelease,
        inject: true,
        finalize: false,
      },
      sourcemaps: {
        // Emit repository-relative sources (Client/src/..., node_modules/...)
        // in the maps handed to Sentry instead of build-machine-relative or
        // map-directory-relative fragments.
        rewriteSources: (source) =>
          rewriteSentrySource(source, { clientRoot, repoRoot }),
      },
      // Upload/release errors must not destroy the deliverable: the site and
      // reports are still emitted. The receiver-side verification checks
      // whether the upload actually arrived.
      errorHandler: (error) => {
        console.warn(
          `[sentry-vite-plugin] Sentry upload step failed, build continues: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      },
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  optimizeDeps: {
    exclude: ["axios"],
  },
  css: {
    modules: {
      localsConvention: "camelCaseOnly",
    },
  },
  build: {
    rollupOptions: {
      external: ["axios"],
    },

    // Generate full source maps for Sentry/maintainers, but in "hidden" mode:
    // Vite/Rollup still emit the .map files (the guard relocates them out of
    // dist and the Sentry plugin uploads them), yet no sourceMappingURL
    // comment is appended to the delivered JS/CSS.
    sourcemap: "hidden",
  },
  preview: {
    // Listen on all interfaces so both 127.0.0.1 and localhost probes reach
    // the preview server (the default localhost binding may be IPv6-only).
    host: true,
    port: 4173,
    strictPort: false,
  },
});
