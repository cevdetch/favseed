// favseed/vite: the favicon set as a Vite plugin. In dev it is built on the first request for
// an icon and served from memory; in a build it is emitted at the output root. Nothing is
// written to public/, and a file there with a name favseed emits is never shadowed.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

import { buildFiles, CONFIG_FILES, engineVersions, FavseedError, loadConfigFile } from '../bin/favseed.mjs';
import {
  CONFIG_KEYS,
  configurationError,
  manifestPurpose,
  normaliseOptions,
  resolveOptions,
  unknownOptions,
} from '../lib/config.mjs';
import { declaresIcon, DEFAULT_BG, linkTags, manifestIcons } from '../lib/core.mjs';
import { cacheKey, favseedVersion, pruneCache, readSlot, writeSlot } from './cache.mjs';

/**
 * Resolve a path the way Vite resolves `config.root` on Windows: through the OS's native
 * realpath (`fs.realpathSync.native`), not Node's pure-JS `fs.realpathSync`. The two normally
 * agree, but on a Windows CI runner the temp directory often contains an 8.3 short component
 * (`RUNNER~1` for a long account name) — only the native call, which asks the OS to resolve
 * the path, expands that back to its long form; the JS reimplementation just walks symlinks
 * and leaves it short. `.native` resolves symlinks too, so it is exactly right on Linux/macOS
 * as well (including macOS's `/var` -> `/private/var`). Falls back to the non-native realpath,
 * then the path itself, for anything that does not exist yet.
 * `resolvers` is injectable so the fallback chain can be tested without a real 8.3 path.
 */
export const toRealPath = (p, resolvers = {}) => {
  const { native = realpathSync.native, fallback = realpathSync } = resolvers;
  try {
    return native(p);
  } catch {
    try {
      return fallback(p);
    } catch {
      return p;
    }
  }
};

/**
 * The icon entries favseed's manifest would list, for vite-plugin-pwa's `manifest.icons`.
 * Synchronous, because vite.config runs before any build; pass the sizes, bg and base the
 * favseed plugin uses. vite-plugin-pwa offers no public API to set them from another plugin.
 */
export const favseedIcons = ({ sizes, bg, base } = {}) => {
  const o = normaliseOptions({ sizes, bg, base });
  return manifestIcons({ sizes: o.sizes, base: o.base, purpose: manifestPurpose(o.bg) });
};

const VIRTUAL = 'virtual:favseed';
const RESOLVED = '\0virtual:favseed';
const PWA = 'vite-plugin-pwa';
const TYPES = { ico: 'image/x-icon', svg: 'image/svg+xml', png: 'image/png', webmanifest: 'application/manifest+json' };
// Options are an object here, so an error names `vars`, not the CLI's `--var`.
const message = (e) =>
  e instanceof FavseedError ? `favseed: ${configurationError(e).message}` : String(e?.message ?? e);

/**
 * Only a real build's client environment emits. Astro also runs a `client` environment in
 * `dev` mode (its sync server), a `prerender` one and, for SSR, an `ssr` one; emitting there
 * leaves dead copies in dist/server/ or warns that emitFile is not supported in serve mode.
 */
const emitsHere = (env) => env?.mode === 'build' && env.config?.consumer === 'client';

const PLUGIN_KEYS = CONFIG_KEYS.filter((key) => key !== 'out');

export default function favseed(options = {}) {
  if ('out' in options)
    throw new FavseedError("the Vite plugin has no 'out': Vite's build.outDir decides where the files go");
  const unknown = unknownOptions(options, PLUGIN_KEYS);
  if (unknown) throw new FavseedError(unknown);
  let root,
    publicDir,
    viteBase,
    cacheDir,
    logger,
    pwa = null;
  // Kept per mode: configResolved can fire on one instance for a dev-mode server and for the
  // build (Astro runs both in one `astro build`), and dev forces effort 'fast'. One shared
  // promise would let the first caller decide the effort of the release bytes.
  const settings = { dev: null, build: null }; // Promise<{ merged, o, names, links }>
  const sets = { dev: null, build: null }; // Promise<{ name, bytes }[]>
  let built = null; // the files this build emits
  const warned = new Set();
  const warnOnce = (text) => {
    if (!warned.has(text)) {
      warned.add(text);
      logger.warn(text);
    }
  };

  /** Plugin options over favseed.config.* in the Vite root over the defaults. */
  const resolveSettings = async (dev) => {
    const { config, file, ignored } = await loadConfigFile(root);
    for (const f of ignored) warnOnce(`favseed: ${f} ignored: ${file} is the config file in use`);
    // Vite's base is the default when it is a path. './' (relative) and a URL (a CDN) say
    // where the bundle lives, not the path the icons are served under.
    const vitePath = /^\/(?!\/)/.test(viteBase) ? viteBase : null;
    if ((options.base ?? config.base) === undefined && vitePath === null) {
      warnOnce(
        `favseed: Vite's base '${viteBase}' is not a path, so the icon links use '/'; set base in the favseed options to change it`,
      );
    }
    const merged = resolveOptions({ input: 'src/logo.svg', base: vitePath ?? '/' }, config, options);
    delete merged.out;
    merged.input = resolve(root, merged.input);
    // Dev serves one quick encode per raster; the build's own effort makes the shipped bytes.
    if (dev) merged.effort = 'fast';
    if (merged.bg === undefined) {
      warnOnce(
        `favseed: bg not given, using ${DEFAULT_BG} for the padded icons (iOS composites transparent icons onto black)`,
      );
    }
    // vite-plugin-pwa writes and links its own manifest.webmanifest.
    if (pwa && merged.manifest) {
      warnOnce(
        'favseed: vite-plugin-pwa writes the manifest, so favseed does not; pass favseedIcons() to its manifest.icons',
      );
    }
    if (pwa) merged.manifest = false;
    const o = normaliseOptions(merged);
    const names = [
      'icon.svg',
      'favicon.ico',
      'apple-touch-icon.png',
      ...o.sizes.map((s) => `icon-${s}.png`),
      ...(o.manifest ? ['site.webmanifest'] : []),
    ];
    return { merged, o, names, links: linkTags(o.base, Boolean(o.manifest)) };
  };

  const settingsFor = (mode) => {
    if (!settings[mode]) {
      settings[mode] = resolveSettings(mode === 'dev');
      // Awaited later, by the hook that needs it; this stops Node reporting the rejection
      // of a bad option as unhandled in the meantime.
      settings[mode].catch(() => {});
    }
    return settings[mode];
  };

  /** The set for a mode's settings, from the cache when the key matches. */
  const setFor = (mode) =>
    (sets[mode] ??= (async () => {
      const { merged } = await settingsFor(mode);
      const source = await readFile(merged.input).catch(() => {
        throw new FavseedError(`no such file: ${merged.input}`);
      });
      const key = cacheKey({ version: favseedVersion(), source, options: merged, engine: engineVersions() });
      // Pruned on a hit too: it marks the slot as used, so the eight kept are the most recently
      // used rather than the most recently built.
      const prune = () =>
        pruneCache(cacheDir, key).catch((e) => warnOnce(`favseed: could not prune the icon cache: ${e.message}`));
      const hit = await readSlot(cacheDir, key);
      if (hit) {
        await prune();
        return hit;
      }
      const fresh = await buildFiles({ ...merged, onWarn: (m) => warnOnce(`favseed: ${m}`) });
      await writeSlot(cacheDir, key, fresh.files);
      await prune();
      return fresh.files;
    })());

  /**
   * True when public/ holds anything but favseed's bytes under a name favseed emits: a
   * different file, a directory, or a broken symlink, which existsSync reports as absent.
   */
  const clash = (f) => {
    if (!publicDir) return false;
    const p = join(publicDir, f.name);
    try {
      lstatSync(p);
    } catch {
      return false;
    }
    try {
      return !Buffer.from(f.bytes).equals(readFileSync(p));
    } catch {
      return true;
    }
  };

  // Vite's configResolved realpaths `root` but takes an already-absolute `publicDir` (e.g.
  // Astro's) as given, so a symlinked project directory (macOS puts the temp dir behind
  // /var -> /private/var) makes the two diverge; resolve both the same way before comparing.
  /** Where the clashing file is, from the root: public/ for Vite, often static/ for Astro. */
  const publicPath = (f) =>
    relative(toRealPath(root), join(toRealPath(publicDir), f.name))
      .split(sep)
      .join('/');

  return {
    name: 'favseed',

    configResolved(config) {
      root = config.root;
      publicDir = config.publicDir || null;
      viteBase = config.base;
      logger = config.logger;
      cacheDir = join(root, 'node_modules', '.cache', 'favseed');
      pwa = config.plugins.find((p) => p.name === PWA) ?? null;
    },

    configureServer(server) {
      // Registered here, not returned: as a post hook, public/ and a framework's router
      // answer first.
      // eslint-disable-next-line no-async-endpoint-handlers -- every await is inside the try
      server.middlewares.use(async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        // Astro strips its base from req.url before later middleware; Connect keeps the original.
        const path = (req.originalUrl ?? req.url ?? '').split('?')[0];
        let name, files;
        try {
          // favseed's base, not Vite's: the icons are served where the links point. Astro
          // leaves Vite's base at '/' in dev and handles its own base in a middleware.
          const { names, o } = await settingsFor('dev');
          if (!path.startsWith(o.base)) return next();
          name = path.slice(o.base.length);
          if (!names.includes(name)) return next();
          files = await setFor('dev');
        } catch (e) {
          sets.dev = null; // try again on the next request or change
          warnOnce(message(e));
          return next();
        }
        const f = files.find((x) => x.name === name);
        if (!f) return next();
        if (clash(f)) {
          warnOnce(`favseed: ${publicPath(f)} exists and is not the file favseed builds; serving yours`);
          return next();
        }
        res.setHeader('Content-Type', TYPES[name.split('.').pop()]);
        res.setHeader('Content-Length', f.bytes.byteLength);
        res.setHeader('Cache-Control', 'no-cache');
        res.end(req.method === 'HEAD' ? undefined : Buffer.from(f.bytes));
      });

      // The mark and the config file can sit outside the module graph, and outside the root.
      const watched = new Set();
      const watch = async () => {
        let s = null;
        try {
          s = await settingsFor('dev');
        } catch {
          /* a bad option: watch the config files */
        }
        const paths = [...CONFIG_FILES.map((f) => join(root, f)), ...(s ? [s.merged.input] : [])];
        for (const p of paths)
          if (!watched.has(p)) {
            watched.add(p);
            server.watcher.add(p);
          }
      };
      watch();
      const onChange = async (file) => {
        if (!watched.has(resolve(file))) return;
        settings.dev = null;
        sets.dev = null;
        warned.clear();
        await watch();
        const env = server.environments.client;
        const mod = env.moduleGraph.getModuleById(RESOLVED);
        if (mod) env.moduleGraph.invalidateModule(mod);
        server.ws.send({ type: 'full-reload' });
      };
      for (const event of ['change', 'add', 'unlink']) server.watcher.on(event, onChange);
    },

    async buildStart() {
      if (!emitsHere(this.environment)) return;
      try {
        built = await setFor('build');
      } catch (e) {
        sets.build = null;
        this.error(message(e));
      }
      // Here, not in generateBundle: an error here leaves the previous dist/ in place.
      for (const f of built) {
        if (clash(f)) {
          this.error(
            `favseed: ${publicPath(f)} exists and is not the file favseed builds. ` +
              "Delete it to use favseed's, or remove the favseed plugin to keep yours.",
          );
        }
      }
      if (pwa?.api?.pwaAssetsGenerator && (await pwa.api.pwaAssetsGenerator())) {
        this.warn("favseed: vite-plugin-pwa's pwaAssets also writes favicon.ico and touch icons; turn one of them off");
      }
    },

    generateBundle() {
      if (!emitsHere(this.environment) || !built) return;
      for (const f of built) this.emitFile({ type: 'asset', fileName: f.name, source: f.bytes });
    },

    transformIndexHtml: {
      order: 'post',
      async handler(html, ctx) {
        if (declaresIcon(html) || !html.includes('</head>')) return html;
        const { links } = await settingsFor(ctx.server ? 'dev' : 'build');
        return html.replace('</head>', `${links}</head>`);
      },
    },

    resolveId: (id) => (id === VIRTUAL ? RESOLVED : null),

    async load(id) {
      if (id !== RESOLVED) return null;
      const { names, links, o } = await settingsFor(this.environment?.mode === 'dev' ? 'dev' : 'build');
      const files = names.map((name) => ({ name, href: `${o.base}${name}`, type: TYPES[name.split('.').pop()] }));
      return `export const links = ${JSON.stringify(links)};\nexport const files = ${JSON.stringify(files)};\n`;
    },
  };
}
