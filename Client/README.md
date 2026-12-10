# PolyLink Client

React + Vite frontend for PolyLink.

## Build

```bash
npm run build      # vite build -> Client/dist (the only published directory)
npm run preview    # serve Client/dist locally (http://localhost:4173)
npm test           # vitest run
```

### Build reports and source maps

Every `npm run build` produces two kinds of report:

- **Public report — `Client/dist/stats.html`** (shipped with the site). It lists
  only the site-relative path and exact byte count of each JS/CSS asset in the
  current release. It contains no module tree, source paths, build-machine
  paths, scripts or source-map references.
- **Maintainer detail — outside `Client/dist` (never deployed):**
  - `Client/stats.html` — the interactive rollup-plugin-visualizer treemap
    (moved out of the publish directory; auto-open is disabled for CI).
  - `Client/reports/bundle-modules.html` and `bundle-modules.json` — a static
    per-chunk breakdown of repository-relative module paths and rendered
    sizes for this round's chunking.
  - `Client/.sentry/sourcemaps/**/*.map` plus `manifest.json` — the generated
    source maps, relocated out of `dist` with `sources` normalized to
    repository-relative paths (`Client/src/...`, `node_modules/...`).

Source maps are generated as **hidden** maps: the `.map` files exist for
Sentry/maintainers but no `sourceMappingURL` comment is appended to the
delivered JS/CSS, and the build guard fails the build if a map file or map
reference remains in `Client/dist`. `npm run preview` answers `404` for any
`*.map` URL while SPA routes and static assets keep working.

### Sentry upload settings

The Sentry Vite plugin reads the standard environment variables:

| Variable | Purpose |
| --- | --- |
| `SENTRY_RELEASE` | Release name shared by the uploaded maps and the SDK (`window.SENTRY_RELEASE` / `Sentry.init({ release })`) |
| `SENTRY_AUTH_TOKEN` | Auth token for release creation and map upload |
| `SENTRY_ORG` / `SENTRY_PROJECT` | Defaults to `polylink` / `frontend-polylink` |
| `SENTRY_URL` | Base URL for self-hosted or mock Sentry receivers |

When the upload settings are left empty (no `SENTRY_AUTH_TOKEN`), the plugin
skips release creation and map upload entirely; the build still completes and
produces the site and both reports, and no request reaches a Sentry receiver.
