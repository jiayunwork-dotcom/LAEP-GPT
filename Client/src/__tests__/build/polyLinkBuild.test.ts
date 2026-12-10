import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assertNoPublicMapReferences,
  buildChunkReports,
  collectDeliverableAssets,
  createPolyLinkBuildGuardPlugin,
  createPreviewMapGuardPlugin,
  relocateSourceMaps,
  renderModuleReportHtml,
  renderPublicStatsHtml,
  resolveSourceToRepoPath,
  rewriteSentrySource,
  type DeliverableAsset,
} from "../../../build/polyLinkBuild";

const tmpRoots: string[] = [];

interface MockResponse {
  statusCode: number;
  headers: Record<string, string>;
  ended: boolean;
  setHeader(name: string, value: string): void;
  end(): void;
}

async function makeTmpDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `polylink-${prefix}-`));
  tmpRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tmpRoots.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true }))
  );
});

async function writeFile(absolute: string, content: string | Buffer): Promise<void> {
  await fsp.mkdir(path.dirname(absolute), { recursive: true });
  await fsp.writeFile(absolute, content);
}

describe("collectDeliverableAssets", () => {
  it("lists only JS/CSS with site-relative paths and exact byte counts", async () => {
    const dist = await makeTmpDir("assets");
    const js = "const a = 1;\n".repeat(10);
    const css = ".a{color:red}\n".repeat(5);
    await writeFile(path.join(dist, "assets", "index-abc.js"), js);
    await writeFile(path.join(dist, "assets", "index-def.css"), css);
    await writeFile(path.join(dist, "assets", "index-abc.js.map"), '{"version":3}');
    await writeFile(path.join(dist, "nested", "chunk.mjs"), "export default 1");
    await writeFile(path.join(dist, "stats.html"), "<html></html>");

    const assets = collectDeliverableAssets(dist);

    expect(assets).toEqual([
      {
        relativePath: "assets/index-abc.js",
        bytes: Buffer.byteLength(js),
        kind: "javascript",
      },
      {
        relativePath: "assets/index-def.css",
        bytes: Buffer.byteLength(css),
        kind: "stylesheet",
      },
      {
        relativePath: "nested/chunk.mjs",
        bytes: Buffer.byteLength("export default 1"),
        kind: "javascript",
      },
    ]);
    // Sorted deterministically by site-relative path.
    expect(assets.map((a) => a.relativePath)).toEqual([
      "assets/index-abc.js",
      "assets/index-def.css",
      "nested/chunk.mjs",
    ]);
  });
});

describe("renderPublicStatsHtml", () => {
  const assets: DeliverableAsset[] = [
    { relativePath: "assets/index-a1b2.js", bytes: 1_925_701, kind: "javascript" },
    { relativePath: "assets/index-c3d4.css", bytes: 160_137, kind: "stylesheet" },
  ];

  it("shows every JS/CSS path and exact byte count", () => {
    const html = renderPublicStatsHtml(assets);
    expect(html).toContain("assets/index-a1b2.js");
    expect(html).toContain("assets/index-c3d4.css");
    expect(html).toContain("1925701");
    expect(html).toContain("160137");
  });

  it("never embeds source, module or build-machine paths or map links", () => {
    const html = renderPublicStatsHtml(assets);
    for (const forbidden of [
      "/workspace",
      "node_modules",
      ".tsx",
      ".ts",
      "ScheduleBuilder",
      "sourceMappingURL",
      "sourcemap",
      "<script",
      "src/",
      "import(",
      "sourcesContent",
    ]) {
      expect(html.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });

  it("escapes asset paths", () => {
    const html = renderPublicStatsHtml([
      { relativePath: 'assets/weird"<x>.js', bytes: 1, kind: "javascript" },
    ]);
    expect(html).toContain("assets/weird&quot;&lt;x&gt;.js");
    expect(html).not.toContain('weird"<x>');
  });
});

describe("source path normalization", () => {
  it("resolves map-relative sources to repository-relative paths", () => {
    const repoRoot = "/repo";
    const mapFile = "/repo/Client/dist/assets/index-hash.js.map";

    expect(
      resolveSourceToRepoPath("../../src/pages/ScheduleBuilder.tsx", mapFile, repoRoot)
    ).toBe("Client/src/pages/ScheduleBuilder.tsx");
    expect(
      resolveSourceToRepoPath(
        "../../../node_modules/react/index.js",
        mapFile,
        repoRoot
      )
    ).toBe("node_modules/react/index.js");
    expect(
      resolveSourceToRepoPath("/repo/Client/src/main.tsx", mapFile, repoRoot)
    ).toBe("Client/src/main.tsx");
  });

  it("rewrites the Sentry upload hook output to clean repo-relative paths", () => {
    // Use the real workspace layout so on-disk candidate resolution succeeds.
    const result = rewriteSentrySource("../../src/pages/ScheduleBuilder.tsx", {
      clientRoot: "/workspace/Client",
      repoRoot: "/workspace",
    });
    expect(result).toBe("Client/src/pages/ScheduleBuilder.tsx");

    const dep = rewriteSentrySource(
      "../../../node_modules/react/cjs/react.production.min.js",
      { clientRoot: "/workspace/Client", repoRoot: "/workspace" }
    );
    expect(dep).toBe("node_modules/react/cjs/react.production.min.js");

    // Already repository-relative input stays stable (idempotent).
    const again = rewriteSentrySource("Client/src/pages/ScheduleBuilder.tsx", {
      clientRoot: "/workspace/Client",
      repoRoot: "/workspace",
    });
    expect(again).toBe("Client/src/pages/ScheduleBuilder.tsx");
  });

  it("handles file:// protocol sources", () => {
    const out = rewriteSentrySource("file:///workspace/Client/src/App.tsx", {
      clientRoot: "/workspace/Client",
      repoRoot: "/workspace",
    });
    expect(out).toBe("Client/src/App.tsx");
  });
});

describe("relocateSourceMaps", () => {
  it("moves maps out of dist and normalizes their sources", async () => {
    const root = await makeTmpDir("maps");
    const dist = path.join(root, "Client", "dist");
    const archive = path.join(root, "Client", ".sentry", "sourcemaps");
    const mapPath = path.join(dist, "assets", "index-hash.js.map");
    await writeFile(
      mapPath,
      JSON.stringify({
        version: 3,
        file: "index-hash.js",
        debugId: "debug-uuid-1234",
        sources: ["../../src/pages/ScheduleBuilder.tsx", "../../../node_modules/react/index.js"],
        mappings: "",
      })
    );

    const entries = await relocateSourceMaps(dist, archive, root);

    expect(fs.existsSync(mapPath)).toBe(false);
    const archived = path.join(archive, "assets", "index-hash.js.map");
    expect(fs.existsSync(archived)).toBe(true);
    const archivedMap = JSON.parse(await fsp.readFile(archived, "utf8"));
    expect(archivedMap.sources).toEqual([
      "Client/src/pages/ScheduleBuilder.tsx",
      "node_modules/react/index.js",
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      mapPath: "assets/index-hash.js.map",
      formerPublicPath: "/assets/index-hash.js.map",
      bundlePath: "assets/index-hash.js",
      debugId: "debug-uuid-1234",
    });
  });
});

describe("buildChunkReports", () => {
  it("groups module relative paths and sizes per chunk", () => {
    const bundle = {
      "assets/index-hash.js": {
        type: "chunk",
        fileName: "assets/index-hash.js",
        modules: {
          "/workspace/Client/src/pages/ScheduleBuilder.tsx": {
            renderedLength: 4200,
            originalLength: 9000,
          },
          "\u0000/workspace/node_modules/react/index.js?commonjs-module": {
            renderedLength: 300,
            originalLength: 500,
          },
        },
      },
    };
    const reports = buildChunkReports(bundle, "/workspace/Client/dist", "/workspace");
    expect(reports).toHaveLength(1);
    expect(reports[0].chunkPath).toBe("assets/index-hash.js");
    expect(reports[0].modules[0]).toEqual({
      modulePath: "Client/src/pages/ScheduleBuilder.tsx",
      renderedBytes: 4200,
      originalBytes: 9000,
    });
    expect(reports[0].modules[1].modulePath).toBe("node_modules/react/index.js");
    // Largest module first.
    expect(reports[0].modules.map((m) => m.renderedBytes)).toEqual([4200, 300]);
  });
});

describe("assertNoPublicMapReferences", () => {
  it("passes for clean hidden-map output", async () => {
    const dist = await makeTmpDir("guard-ok");
    await writeFile(path.join(dist, "assets", "app.js"), "console.log(1);\n//# debugId=abc\n");
    await writeFile(path.join(dist, "assets", "app.css"), ".a{color:red}\n");
    const assets = collectDeliverableAssets(dist);
    expect(() => assertNoPublicMapReferences(dist, assets)).not.toThrow();
  });

  it("throws when a sourceMappingURL comment remains", async () => {
    const dist = await makeTmpDir("guard-link");
    await writeFile(
      path.join(dist, "assets", "app.js"),
      "console.log(1);\n//# sourceMappingURL=app.js.map\n"
    );
    const assets = collectDeliverableAssets(dist);
    expect(() => assertNoPublicMapReferences(dist, assets)).toThrow(/sourceMappingURL/);
  });

  it("throws when a map file is still inside dist", async () => {
    const dist = await makeTmpDir("guard-map");
    await writeFile(path.join(dist, "assets", "app.js"), "console.log(1);\n");
    await writeFile(path.join(dist, "assets", "app.js.map"), "{}");
    const assets = collectDeliverableAssets(dist);
    expect(() => assertNoPublicMapReferences(dist, assets)).toThrow(/source map/);
  });
});

describe("polylinkBuildGuardPlugin (closeBundle end-to-end)", () => {
  it("produces the public report, maintainer detail, manifest and removes maps", async () => {
    const root = await makeTmpDir("plugin");
    const clientRoot = path.join(root, "Client");
    const repoRoot = root;
    const dist = path.join(clientRoot, "dist");
    const jsContent = "const schedulePage = () => 'schedule-builder';\n".repeat(20);
    const cssContent = ".schedule{display:flex}\n".repeat(10);
    await writeFile(path.join(dist, "assets", "index-round1.js"), jsContent);
    await writeFile(path.join(dist, "assets", "index-round1.css"), cssContent);
    await writeFile(
      path.join(dist, "assets", "index-round1.js.map"),
      JSON.stringify({
        version: 3,
        debugId: "round1-debug",
        sources: ["../../src/pages/ScheduleBuilder.tsx"],
        mappings: "AAAA",
      })
    );

    const plugin = createPolyLinkBuildGuardPlugin({
      clientRoot,
      repoRoot,
      release: "same-release",
    }) as unknown as {
      writeBundle: (opts: unknown, bundle: unknown) => void;
      closeBundle: () => Promise<void>;
    };

    const bundle = {
      "assets/index-round1.js": {
        type: "chunk",
        fileName: "assets/index-round1.js",
        modules: {
          [path.join(repoRoot, "Client", "src", "pages", "ScheduleBuilder.tsx")]: {
            renderedLength: 777,
            originalLength: 1500,
          },
        },
      },
    };
    plugin.writeBundle({}, bundle);
    await plugin.closeBundle();

    // No maps remain in the published directory.
    expect(fs.existsSync(path.join(dist, "assets", "index-round1.js.map"))).toBe(false);
    expect(
      walkForMaps(dist)
    ).toHaveLength(0);

    // Public report is the minimal path+bytes manifest.
    const publicHtml = await fsp.readFile(path.join(dist, "stats.html"), "utf8");
    expect(publicHtml).toContain("assets/index-round1.js");
    expect(publicHtml).toContain("assets/index-round1.css");
    expect(publicHtml).toContain(String(Buffer.byteLength(jsContent)));
    expect(publicHtml).toContain(String(Buffer.byteLength(cssContent)));
    for (const forbidden of ["/workspace", "ScheduleBuilder", "sourceMappingURL", "<script"]) {
      expect(publicHtml.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }

    // Maintainer detail exists outside dist with module relative paths/sizes.
    const detailHtml = await fsp.readFile(
      path.join(clientRoot, "reports", "bundle-modules.html"),
      "utf8"
    );
    expect(detailHtml).toContain("Client/src/pages/ScheduleBuilder.tsx");
    expect(detailHtml).toContain("777");
    expect(detailHtml).toContain("index-round1.js");

    const detailJson = JSON.parse(
      await fsp.readFile(path.join(clientRoot, "reports", "bundle-modules.json"), "utf8")
    );
    expect(detailJson.release).toBe("same-release");
    expect(detailJson.chunks[0].modules[0].modulePath).toBe(
      "Client/src/pages/ScheduleBuilder.tsx"
    );

    // Map archive + manifest live outside dist.
    const archivedMap = path.join(
      clientRoot,
      ".sentry",
      "sourcemaps",
      "assets",
      "index-round1.js.map"
    );
    expect(fs.existsSync(archivedMap)).toBe(true);
    const manifest = JSON.parse(
      await fsp.readFile(path.join(clientRoot, ".sentry", "manifest.json"), "utf8")
    );
    expect(manifest.release).toBe("same-release");
    expect(manifest.maps[0].formerPublicPath).toBe("/assets/index-round1.js.map");
  });

  it("renders the maintainer report with per-chunk grouping", () => {
    const html = renderModuleReportHtml({
      release: "r1",
      generatedAt: "2026-01-01T00:00:00.000Z",
      assets: [],
      maps: [],
      chunks: [
        {
          chunkPath: "assets/a.js",
          chunkBytes: 100,
          modules: [{ modulePath: "Client/src/A.ts", renderedBytes: 50, originalBytes: 90 }],
        },
        {
          chunkPath: "assets/b.js",
          chunkBytes: 200,
          modules: [{ modulePath: "Client/src/B.ts", renderedBytes: 120, originalBytes: 200 }],
        },
      ],
    });
    expect(html.indexOf("assets/a.js")).toBeLessThan(html.indexOf("assets/b.js") + 1);
    expect(html).toContain("Client/src/A.ts");
    expect(html).toContain("Client/src/B.ts");
  });
});

describe("createPreviewMapGuardPlugin", () => {
  function invokeMiddleware(requestUrl: string) {
    type MiddlewareFn = (req: { url: string }, res: MockResponse, next: () => void) => void;
    let middleware: MiddlewareFn | undefined;
    const plugin = createPreviewMapGuardPlugin();
    const server = {
      middlewares: {
        use(fn: MiddlewareFn) {
          middleware = fn;
        },
      },
    };
    (
      plugin as unknown as {
        configurePreviewServer: (s: { middlewares: { use: (fn: MiddlewareFn) => void } }) => void;
      }
    ).configurePreviewServer(server);

    const res: MockResponse = {
      statusCode: 200,
      headers: {},
      ended: false,
      setHeader(name: string, value: string) {
        this.headers[name] = value;
      },
      end() {
        this.ended = true;
      },
    };
    const req = { url: requestUrl };
    let nextCalled = false;
    if (!middleware) {
      throw new Error("preview map guard middleware was not registered");
    }
    middleware(req, res, () => {
      nextCalled = true;
    });
    return { res, nextCalled };
  }

  it("returns 404 for any .map URL instead of SPA fallback", () => {
    for (const url of [
      "/assets/index-hash.js.map",
      "/assets/index-hash.css.map?x=1",
      "/old/path/to/source.map",
    ]) {
      const { res, nextCalled } = invokeMiddleware(url);
      expect(res.statusCode).toBe(404);
      expect(res.ended).toBe(true);
      expect(res.headers["Content-Type"]).toContain("text/plain");
      expect(nextCalled).toBe(false);
    }
  });

  it("passes page routes and asset requests through to Vite", () => {
    for (const url of [
      "/",
      "/schedule-builder",
      "/schedule-builder/abc123",
      "/stats.html",
      "/assets/index-hash.js",
      "/assets/index-hash.css",
      "/polylink.svg",
    ]) {
      const { res, nextCalled } = invokeMiddleware(url);
      expect(nextCalled).toBe(true);
      expect(res.statusCode).toBe(200);
      expect(res.ended).toBe(false);
    }
  });
});

function walkForMaps(root: string): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length) {
    const current = stack.pop() as string;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(absolute);
      else if (entry.isFile() && entry.name.endsWith(".map")) out.push(absolute);
    }
  }
  return out;
}
