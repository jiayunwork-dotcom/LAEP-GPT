/**
 * PolyLink build-time report + source-map guard.
 *
 * Two kinds of build report are produced from the same `vite build`:
 *
 * 1. `Client/dist/stats.html` — the *public* report that is shipped with the
 *    static site (Azure Static Web Apps publishes `Client/dist`). It contains
 *    only the site-relative path and the exact byte count of every JS/CSS
 *    asset of the current build. It never embeds module trees, source paths,
 *    build-machine paths or source-map references.
 *
 * 2. Maintainer-only artifacts outside `Client/dist`:
 *    - `Client/reports/bundle-modules.html` / `.json` — a standalone detail
 *      grouped by this round's chunks, with repo-relative module paths and
 *      rendered sizes.
 *    - `Client/.sentry/sourcemaps/**.map` — the generated maps moved out of
 *      the published directory, normalized to repo-relative `sources`, plus
 *      `manifest.json`. The Sentry Vite plugin independently uploads the
 *      maps during `writeBundle` when upload settings are provided.
 *
 * Nothing in this module is imported by the application bundle; it is only
 * used by `vite.config.ts` and by the regression tests.
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Plugin } from "vite";

export const PUBLIC_STATS_FILE = "stats.html";
export const MODULE_REPORT_DIR = "reports";
export const MODULE_REPORT_HTML = "bundle-modules.html";
export const MODULE_REPORT_JSON = "bundle-modules.json";
export const MAP_ARCHIVE_DIR = path.join(".sentry", "sourcemaps");
export const MAP_MANIFEST_FILE = path.join(".sentry", "manifest.json");

const PROTOCOL_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

export type AssetKind = "javascript" | "stylesheet";

export interface DeliverableAsset {
  /** POSIX path relative to the published `dist` root, e.g. `assets/index-a1b2.js`. */
  relativePath: string;
  /** Exact size of the delivered file in bytes. */
  bytes: number;
  kind: AssetKind;
}

export interface ModuleSizeRecord {
  /** POSIX path relative to the repository root, e.g. `Client/src/pages/ScheduleBuilder.tsx`. */
  modulePath: string;
  /** Rendered contribution of the module inside its chunk, in bytes. */
  renderedBytes: number;
  /** Original (pre-render) module length, in bytes when available. */
  originalBytes: number;
}

export interface ChunkModuleReport {
  /** Site-relative path of the chunk, e.g. `assets/index-a1b2.js`. */
  chunkPath: string;
  /** Exact delivered chunk size in bytes. */
  chunkBytes: number;
  modules: ModuleSizeRecord[];
}

export interface MapManifestEntry {
  /** POSIX path of the archived map relative to the map archive root. */
  mapPath: string;
  /** Original public URL path that used to expose the map. */
  formerPublicPath: string;
  /** Site-relative path of the bundle the map belongs to. */
  bundlePath: string;
  bytes: number;
  debugId: string | null;
}

export interface BuildReportData {
  release: string;
  generatedAt: string;
  assets: DeliverableAsset[];
  chunks: ChunkModuleReport[];
  maps: MapManifestEntry[];
}

export interface BuildGuardOptions {
  /** Absolute path of the Client workspace directory (contains `dist`). */
  clientRoot: string;
  /** Absolute path of the git/repository root (parent of `Client`). */
  repoRoot: string;
  /** `SENTRY_RELEASE` value for this build, used only as report metadata. */
  release?: string;
}

export interface RewriteSourceOptions {
  clientRoot: string;
  repoRoot: string;
  /** Extra directories in which map-relative sources may be resolved. */
  mapBaseDirs?: string[];
}

/* ------------------------------------------------------------------ */
/* Path helpers                                                        */
/* ------------------------------------------------------------------ */

/** Convert any filesystem path to a POSIX-style relative path string. */
export function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}

/** Strip Rollup's virtual-module NUL prefix and query/hash suffixes. */
export function cleanModuleId(id: string): string {
  let cleaned = id;
  if (cleaned.startsWith("\0")) {
    cleaned = cleaned.slice(1);
  }
  // Query strings such as `?commonjs-module` and hashes are not part of the
  // repository file path.
  cleaned = cleaned.split("?")[0].split("#")[0];
  return cleaned;
}

/**
 * Make an absolute (or resolved) path relative to the repository root and
 * return it in POSIX form. Paths outside the repository are returned as a
 * normalized best-effort relative string.
 */
export function toRepoRelativePath(absolutePath: string, repoRoot: string): string {
  const normalized = path.normalize(absolutePath);
  const relative = path.relative(repoRoot, normalized);
  return toPosixPath(relative || path.basename(normalized));
}

/**
 * Resolve a `sources` entry from a source map against the map file's own
 * directory (the standard source-map resolution rule), then express it as a
 * repository-relative POSIX path.
 */
export function resolveSourceToRepoPath(
  source: string,
  mapFilePath: string,
  repoRoot: string
): string {
  if (PROTOCOL_REGEX.test(source)) {
    // `file:///workspace/...` → `/workspace/...`; http(s) sources are kept
    // without protocol but are not repository files.
    const withoutProtocol = source.replace(PROTOCOL_REGEX, "");
    if (path.isAbsolute(withoutProtocol)) {
      return toRepoRelativePath(withoutProtocol, repoRoot);
    }
    return toPosixPath(withoutProtocol);
  }
  if (path.isAbsolute(source)) {
    return toRepoRelativePath(source, repoRoot);
  }
  const resolved = path.resolve(path.dirname(mapFilePath), source);
  return toRepoRelativePath(resolved, repoRoot);
}

/**
 * Rewrite a source-map `sources` entry for the Sentry upload hook. The hook
 * does not receive the map file path, so map-relative entries (Vite emits
 * `../../src/...` from `dist/assets`) are resolved against the known build
 * layout and checked on disk before falling back to a lexical normalization.
 *
 * The result is always a clean repository-relative POSIX path such as
 * `Client/src/pages/ScheduleBuilder.tsx` or `node_modules/react/index.js`.
 */
export function rewriteSentrySource(
  source: string,
  { clientRoot, repoRoot, mapBaseDirs = [] }: RewriteSourceOptions
): string {
  if (PROTOCOL_REGEX.test(source)) {
    const withoutProtocol = source.replace(PROTOCOL_REGEX, "");
    return path.isAbsolute(withoutProtocol)
      ? toRepoRelativePath(withoutProtocol, repoRoot)
      : toPosixPath(withoutProtocol);
  }
  if (path.isAbsolute(source)) {
    return toRepoRelativePath(cleanModuleId(source), repoRoot);
  }

  const candidateBases = [
    ...mapBaseDirs,
    path.join(clientRoot, "dist", "assets"),
    path.join(clientRoot, "dist"),
    clientRoot,
    repoRoot,
  ];

  for (const base of candidateBases) {
    const candidate = path.resolve(base, source);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return toRepoRelativePath(candidate, repoRoot);
    }
  }

  // Last resort: lexical normalization. If the entry already looks like a
  // repository-relative path (`Client/src/...`, `src/...`, `node_modules/...`)
  // keep it; otherwise collapse leading `../` segments.
  const normalized = toPosixPath(path.normalize(source));
  if (!normalized.startsWith("../") && !normalized.startsWith("/")) {
    return normalized;
  }
  const resolved = path.resolve(repoRoot, source);
  return toRepoRelativePath(resolved, repoRoot);
}

/* ------------------------------------------------------------------ */
/* Filesystem scanning                                                 */
/* ------------------------------------------------------------------ */

/** Recursively list all files under `root`, sorted deterministically. */
export function walkFiles(root: string): string[] {
  if (!fs.existsSync(root)) {
    return [];
  }
  const results: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(absolute);
      } else if (entry.isFile()) {
        results.push(absolute);
      }
    }
  }
  return results.sort();
}

function kindForExtension(filePath: string): AssetKind | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    return "javascript";
  }
  if (ext === ".css") {
    return "stylesheet";
  }
  return null;
}

/**
 * Collect every delivered JS/CSS asset under the publish directory with its
 * site-relative POSIX path and its actual on-disk byte count. Source maps
 * (`.map`) and the report HTML are intentionally excluded.
 */
export function collectDeliverableAssets(distDir: string): DeliverableAsset[] {
  return walkFiles(distDir)
    .map((absolute) => {
      const kind = kindForExtension(absolute);
      if (!kind) {
        return null;
      }
      const relativePath = toPosixPath(path.relative(distDir, absolute));
      const bytes = fs.statSync(absolute).size;
      return { relativePath, bytes, kind } satisfies DeliverableAsset;
    })
    .filter((asset): asset is DeliverableAsset => asset !== null)
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

/* ------------------------------------------------------------------ */
/* HTML rendering                                                      */
/* ------------------------------------------------------------------ */

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBytes(bytes: number): string {
  return bytes.toLocaleString("en-US");
}

/**
 * Render the PUBLIC `dist/stats.html`.
 *
 * The document deliberately contains no scripts, no embedded JSON and no
 * information beyond the site-relative path and exact byte count of each
 * JS/CSS file shipped in this release.
 */
export function renderPublicStatsHtml(assets: DeliverableAsset[]): string {
  const rows = assets
    .map(
      (asset) => `      <tr>
        <td class="file"><code>${escapeHtml(asset.relativePath)}</code></td>
        <td class="bytes">${asset.bytes}</td>
      </tr>`
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>PolyLink Build Assets</title>
    <style>
      :root { color-scheme: light dark; }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        padding: 2rem 1.25rem;
        font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
        background: #0b0f17;
        color: #e5e7eb;
      }
      main { max-width: 56rem; margin: 0 auto; }
      h1 { font-size: 1.35rem; font-weight: 650; margin: 0 0 0.35rem; }
      p.subtitle { margin: 0 0 1.5rem; color: #9ca3af; font-size: 0.92rem; }
      table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
      th, td { text-align: left; padding: 0.6rem 0.75rem; border-bottom: 1px solid #1f2937; }
      th { color: #9ca3af; font-weight: 600; font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; }
      td.bytes, th.bytes { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
      code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.85rem; word-break: break-all; }
      tr:hover td { background: #111827; }
      @media (prefers-color-scheme: light) {
        body { background: #ffffff; color: #111827; }
        th, p.subtitle { color: #6b7280; }
        th, td { border-bottom-color: #e5e7eb; }
        tr:hover td { background: #f9fafb; }
      }
    </style>
  </head>
  <body>
    <main>
      <h1>PolyLink build assets</h1>
      <p class="subtitle">Site-relative paths and exact delivered byte counts for this release.</p>
      <table aria-label="JavaScript and CSS assets shipped with this release">
        <thead>
          <tr>
            <th scope="col">File</th>
            <th scope="col" class="bytes">Bytes</th>
          </tr>
        </thead>
        <tbody>
${rows}
        </tbody>
      </table>
    </main>
  </body>
</html>
`;
}

/**
 * Render the maintainer-only module detail report (static, standalone HTML).
 * Modules are grouped by the chunk they were bundled into for this round.
 */
export function renderModuleReportHtml(data: BuildReportData): string {
  const sections = data.chunks
    .map((chunk) => {
      const rows = chunk.modules
        .map(
          (mod) => `          <tr>
            <td class="module"><code>${escapeHtml(mod.modulePath)}</code></td>
            <td class="bytes">${mod.renderedBytes}</td>
            <td class="bytes">${mod.originalBytes}</td>
          </tr>`
        )
        .join("\n");
      return `      <section class="chunk">
        <h2><code>${escapeHtml(chunk.chunkPath)}</code> <span class="chunk-bytes">${formatBytes(chunk.chunkBytes)} bytes</span></h2>
        <table>
          <thead>
            <tr>
              <th scope="col">Module (repository-relative path)</th>
              <th scope="col" class="bytes">Rendered bytes</th>
              <th scope="col" class="bytes">Original bytes</th>
            </tr>
          </thead>
          <tbody>
${rows}
          </tbody>
        </table>
      </section>`;
    })
    .join("\n");

  const mapRows = data.maps
    .map(
      (map) => `          <tr>
            <td><code>${escapeHtml(map.mapPath)}</code></td>
            <td><code>${escapeHtml(map.formerPublicPath)}</code></td>
            <td class="bytes">${map.bytes}</td>
            <td><code>${escapeHtml(map.debugId ?? "")}</code></td>
          </tr>`
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>PolyLink maintainer bundle detail</title>
    <style>
      :root { color-scheme: light dark; }
      * { box-sizing: border-box; }
      body { margin: 0; padding: 2rem 1.25rem; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #0b0f17; color: #e5e7eb; }
      main { max-width: 72rem; margin: 0 auto; }
      h1 { font-size: 1.4rem; margin: 0 0 0.25rem; }
      .meta { color: #9ca3af; font-size: 0.88rem; margin: 0 0 1.75rem; }
      .notice { border: 1px solid #3b2f12; background: #1c1708; color: #fcd34d; border-radius: 8px; padding: 0.75rem 1rem; font-size: 0.86rem; margin-bottom: 1.75rem; }
      section.chunk { margin-bottom: 2.25rem; }
      h2 { font-size: 1rem; font-weight: 650; margin: 0 0 0.6rem; display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: baseline; }
      .chunk-bytes { color: #9ca3af; font-weight: 400; font-size: 0.82rem; }
      table { width: 100%; border-collapse: collapse; font-size: 0.84rem; margin-bottom: 0.5rem; }
      th, td { text-align: left; padding: 0.42rem 0.6rem; border-bottom: 1px solid #1f2937; vertical-align: top; }
      th { color: #9ca3af; font-weight: 600; font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.04em; }
      td.bytes, th.bytes { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
      code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.8rem; word-break: break-all; }
      tr:hover td { background: #111827; }
      h3 { font-size: 0.95rem; margin: 1.5rem 0 0.6rem; }
      @media (prefers-color-scheme: light) {
        body { background: #ffffff; color: #111827; }
        .meta, .chunk-bytes { color: #6b7280; }
        .notice { border-color: #fde68a; background: #fffbeb; color: #92400e; }
        th, td { border-bottom-color: #e5e7eb; }
        tr:hover td { background: #f9fafb; }
      }
    </style>
  </head>
  <body>
    <main>
      <h1>PolyLink maintainer bundle detail</h1>
      <p class="meta">Release <code>${escapeHtml(data.release || "(unset)")}</code> · generated ${escapeHtml(data.generatedAt)} · ${data.chunks.length} chunk(s), ${data.assets.length} JS/CSS asset(s)</p>
      <div class="notice">Maintainer-only report. This file lives under <code>Client/reports/</code> and is never published with <code>Client/dist</code>. Module paths are relative to the repository root.</div>
${sections}
      <h3>Archived source maps (handed to Sentry, never served)</h3>
      <table>
        <thead>
          <tr>
            <th scope="col">Archive map</th>
            <th scope="col">Former public path</th>
            <th scope="col" class="bytes">Bytes</th>
            <th scope="col">Debug ID</th>
          </tr>
        </thead>
        <tbody>
${mapRows}
        </tbody>
      </table>
    </main>
  </body>
</html>
`;
}

/* ------------------------------------------------------------------ */
/* Bundle analysis + map relocation                                     */
/* ------------------------------------------------------------------ */

interface RollupLikeModule {
  renderedLength?: number;
  originalLength?: number;
}

interface RollupLikeChunk {
  type?: string;
  fileName?: string;
  modules?: Record<string, RollupLikeModule>;
}

interface RollupLikeBundle {
  [fileName: string]: unknown;
}

/** Build per-chunk module records from the Rollup output bundle. */
export function buildChunkReports(
  bundle: RollupLikeBundle,
  distDir: string,
  repoRoot: string
): ChunkModuleReport[] {
  const reports: ChunkModuleReport[] = [];
  for (const value of Object.values(bundle)) {
    const chunk = value as RollupLikeChunk | null;
    if (!chunk || chunk.type !== "chunk" || !chunk.fileName) {
      continue;
    }
    const chunkAbsolutePath = path.join(distDir, chunk.fileName);
    const chunkBytes = fs.existsSync(chunkAbsolutePath)
      ? fs.statSync(chunkAbsolutePath).size
      : 0;

    const modules: ModuleSizeRecord[] = Object.entries(chunk.modules ?? {})
      .map(([id, mod]) => {
        const cleanId = cleanModuleId(id);
        const modulePath = path.isAbsolute(cleanId)
          ? toRepoRelativePath(cleanId, repoRoot)
          : toPosixPath(cleanId);
        return {
          modulePath,
          renderedBytes: typeof mod.renderedLength === "number" ? mod.renderedLength : 0,
          originalBytes: typeof mod.originalLength === "number" ? mod.originalLength : 0,
        };
      })
      .filter((mod) => mod.modulePath.length > 0)
      .sort((a, b) => b.renderedBytes - a.renderedBytes || a.modulePath.localeCompare(b.modulePath));

    reports.push({
      chunkPath: toPosixPath(chunk.fileName),
      chunkBytes,
      modules,
    });
  }
  return reports.sort((a, b) => a.chunkPath.localeCompare(b.chunkPath));
}

/**
 * Move every `*.map` out of `dist` into the maintainer/Sentry archive,
 * rewriting each map's `sources` to repository-relative paths. Returns the
 * manifest entries.
 */
export async function relocateSourceMaps(
  distDir: string,
  archiveDir: string,
  repoRoot: string
): Promise<MapManifestEntry[]> {
  const mapFiles = walkFiles(distDir).filter((file) => file.toLowerCase().endsWith(".map"));
  const entries: MapManifestEntry[] = [];

  for (const mapAbsolutePath of mapFiles) {
    const relativeToDist = toPosixPath(path.relative(distDir, mapAbsolutePath));
    const archiveAbsolutePath = path.join(archiveDir, relativeToDist);
    await fsp.mkdir(path.dirname(archiveAbsolutePath), { recursive: true });

    const raw = await fsp.readFile(mapAbsolutePath, "utf8");
    let map: { sources?: string[]; debugId?: string; debug_id?: string } = {};
    try {
      map = JSON.parse(raw) as typeof map;
    } catch {
      // Keep the map usable even if it is not JSON (should never happen for
      // Vite source maps); move it verbatim.
      await fsp.writeFile(archiveAbsolutePath, raw, "utf8");
      await fsp.rm(mapAbsolutePath, { force: true });
      entries.push({
        mapPath: toPosixPath(path.relative(archiveDir, archiveAbsolutePath)),
        formerPublicPath: `/${relativeToDist}`,
        bundlePath: relativeToDist.replace(/\.map$/i, ""),
        bytes: Buffer.byteLength(raw, "utf8"),
        debugId: null,
      });
      continue;
    }

    if (Array.isArray(map.sources)) {
      map.sources = map.sources.map((source) =>
        resolveSourceToRepoPath(source, mapAbsolutePath, repoRoot)
      );
    }
    const normalized = JSON.stringify(map);
    await fsp.writeFile(archiveAbsolutePath, normalized, "utf8");
    await fsp.rm(mapAbsolutePath, { force: true });

    entries.push({
      mapPath: toPosixPath(path.relative(archiveDir, archiveAbsolutePath)),
      formerPublicPath: `/${relativeToDist}`,
      bundlePath: relativeToDist.replace(/\.map$/i, ""),
      bytes: Buffer.byteLength(normalized, "utf8"),
      debugId: map.debugId ?? map.debug_id ?? null,
    });
  }

  return entries.sort((a, b) => a.mapPath.localeCompare(b.mapPath));
}

/**
 * Fail the build if a delivered script/style still carries a source-map link
 * comment at its tail (the only place bundlers append one). Hidden maps must
 * never produce such a comment.
 */
export function assertNoPublicMapReferences(distDir: string, assets: DeliverableAsset[]): void {
  const mapLinkPattern = /\/\/[#@]\s*sourceMappingURL=|\/\*[#@]\s*sourceMappingURL=/;
  for (const asset of assets) {
    if (asset.kind !== "javascript" && asset.kind !== "stylesheet") {
      continue;
    }
    const absolute = path.join(distDir, asset.relativePath);
    const handle = fs.openSync(absolute, "r");
    try {
      const tailLength = Math.min(1024, asset.bytes);
      const buffer = Buffer.alloc(tailLength);
      fs.readSync(handle, buffer, 0, tailLength, Math.max(0, asset.bytes - tailLength));
      const tail = buffer.toString("utf8");
      if (mapLinkPattern.test(tail)) {
        throw new Error(
          `[polylink-build-guard] ${asset.relativePath} still contains a sourceMappingURL reference; ` +
            "source maps must be generated hidden and moved out of dist."
        );
      }
    } finally {
      fs.closeSync(handle);
    }
  }

  const leftoverMaps = walkFiles(distDir).filter((file) => file.toLowerCase().endsWith(".map"));
  if (leftoverMaps.length > 0) {
    throw new Error(
      `[polylink-build-guard] source map(s) remain inside the published directory: ${leftoverMaps
        .map((file) => toPosixPath(path.relative(distDir, file)))
        .join(", ")}`
    );
  }
}

/* ------------------------------------------------------------------ */
/* Vite plugin                                                        */
/* ------------------------------------------------------------------ */

/**
 * Vite plugin that owns the two-report contract and the source-map boundary:
 *
 * - `writeBundle` captures per-chunk module metadata.
 * - `closeBundle` moves maps out of `dist`, writes the sanitized public
 *   `dist/stats.html`, the maintainer module detail under `reports/` and the
 *   map archive manifest, then verifies no map link/file is public.
 *
 * `closeBundle` runs after every `writeBundle` hook (including the Sentry
 * plugin's upload), so the Sentry plugin has already read and uploaded the
 * maps from `dist` before they are relocated.
 */
export function createPolyLinkBuildGuardPlugin(options: BuildGuardOptions): Plugin {
  const { clientRoot, repoRoot, release = "" } = options;
  const distDir = path.join(clientRoot, "dist");
  const reportsDir = path.join(clientRoot, MODULE_REPORT_DIR);
  const archiveDir = path.join(clientRoot, MAP_ARCHIVE_DIR);
  const manifestPath = path.join(clientRoot, MAP_MANIFEST_FILE);

  let capturedBundle: RollupLikeBundle | null = null;

  return {
    name: "polylink-build-guard",
    apply: "build",
    writeBundle(_outputOptions, bundle) {
      capturedBundle = bundle as RollupLikeBundle;
    },
    async closeBundle() {
      const chunks = capturedBundle
        ? buildChunkReports(capturedBundle, distDir, repoRoot)
        : [];

      // The archive is a per-build artifact store: drop maps from earlier
      // rounds so the archive/manifest only describe this round's files.
      await fsp.rm(archiveDir, { recursive: true, force: true });

      const maps = await relocateSourceMaps(distDir, archiveDir, repoRoot);
      const assets = collectDeliverableAssets(distDir);
      assertNoPublicMapReferences(distDir, assets);

      const generatedAt = new Date().toISOString();
      const reportData: BuildReportData = { release, generatedAt, assets, chunks, maps };

      await fsp.mkdir(reportsDir, { recursive: true });
      await fsp.writeFile(
        path.join(reportsDir, MODULE_REPORT_JSON),
        `${JSON.stringify(reportData, null, 2)}\n`,
        "utf8"
      );
      await fsp.writeFile(
        path.join(reportsDir, MODULE_REPORT_HTML),
        renderModuleReportHtml(reportData),
        "utf8"
      );

      await fsp.mkdir(path.dirname(manifestPath), { recursive: true });
      await fsp.writeFile(
        manifestPath,
        `${JSON.stringify(
          {
            release,
            generatedAt,
            dist: "Client/dist",
            maps: maps.map((entry) => ({ ...entry, archiveRoot: MAP_ARCHIVE_DIR })),
          },
          null,
          2
        )}\n`,
        "utf8"
      );

      await fsp.writeFile(
        path.join(distDir, PUBLIC_STATS_FILE),
        renderPublicStatsHtml(assets),
        "utf8"
      );

      // eslint-disable-next-line no-console
      console.log(
        `[polylink-build-guard] public report: Client/dist/${PUBLIC_STATS_FILE} (${assets.length} JS/CSS asset(s)); ` +
          `maintainer detail: Client/${MODULE_REPORT_DIR}/${MODULE_REPORT_HTML} (${chunks.length} chunk(s)); ` +
          `archived ${maps.length} source map(s) outside dist.`
      );
    },
  };
}

/**
 * Preview-server guard used by `npm run preview`.
 *
 * Vite's SPA fallback would otherwise answer every unknown path (including a
 * removed `/assets/*.js.map` URL) with `index.html` and HTTP 200. Source map
 * URLs must instead answer with a real 404 while extensionless application
 * routes (`/schedule-builder`, ...) keep receiving the SPA fallback.
 *
 * The middleware is registered inside `configurePreviewServer`, which runs
 * before Vite's static asset and HTML fallback middlewares.
 */
export function createPreviewMapGuardPlugin(): Plugin {
  return {
    name: "polylink-preview-map-guard",
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        try {
          const requestUrl = new URL(req.url ?? "/", "http://localhost");
          if (requestUrl.pathname.toLowerCase().endsWith(".map")) {
            res.statusCode = 404;
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.end("404 Not Found: source maps are not published by this site.");
            return;
          }
        } catch {
          // Malformed request URL — let Vite's normal handling deal with it.
        }
        next();
      });
    },
  };
}
