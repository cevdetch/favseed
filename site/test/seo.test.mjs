// Checks on the built site (run `bun --filter favseed-site build` first): every indexable page
// has its own title, description and canonical URL, one H1, a JSON-LD graph whose @id links
// resolve, the header bar, and links that land on a built page and an existing anchor. Markdown
// pages also have their .md alternate and are drawn as cards, the sitemap dates every page, and
// every site link in the README lands on a built page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { join, relative, sep } from 'node:path';
import { pageSources } from '../build/lastmod.mjs';
import { ACCURACY_PCT } from '../../lib/core.mjs';
import { favseedMisses, likePassesOnCommon } from '../../bench/compare/lib.mjs';

const SITE = 'https://favseed.cevdet.ch';
const HOME_TITLE = 'SVG favicon generator: one SVG, an optimised set - favseed';
export const dist = fileURLToPath(new URL('../dist/', import.meta.url));

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );
const pathnameOf = (file) => {
  const path =
    '/' +
    relative(dist, file)
      .split(sep)
      .join('/')
      .replace(/\.html$/, '');
  return path === '/index' ? '/' : path;
};
export const pages = new Map(
  walk(dist)
    .filter((file) => file.endsWith('.html'))
    .map((file) => [pathnameOf(file), readFileSync(file, 'utf8')]),
);
const noindex = (html) => /<meta name="robots" content="[^"]*noindex/.test(html);
export const indexable = [...pages.keys()].filter((path) => !noindex(pages.get(path))).toSorted();
// Every indexable page but the homepage is an article on the Doc layout.
const articles = indexable.filter((path) => path !== '/');
export const urlOf = (path) => new URL(path, SITE).href;

const all = (html, re) => [...html.matchAll(re)].map((match) => match[1]);
const one = (html, re, what) => {
  const found = all(html, re);
  assert.equal(found.length, 1, `${what}: expected one, found ${found.length}`);
  return found[0];
};
const decode = (text) =>
  text
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
// Text of an HTML fragment: strip tags until none are left, so a tag split by another cannot survive one pass.
const textOf = (html) => {
  let previous;
  do {
    previous = html;
    html = html.replace(/<[^>]*>/g, '');
  } while (html !== previous);
  return html;
};
export const meta = (html, key) =>
  decode(one(html, new RegExp(`<meta (?:name|property)="${key}" content="([^"]*)"`, 'g'), key));
export const titleOf = (html) => decode(one(html, /<title>([^<]*)<\/title>/g, 'title'));
export const graphOf = (html) =>
  JSON.parse(one(html, /<script type="application\/ld\+json">([\s\S]*?)<\/script\s*>/gi, 'JSON-LD'));
const isArticle = (node) => node['@type'] === 'TechArticle' || node['@type'] === 'Article';
const articleOf = (path) => graphOf(pages.get(path))['@graph'].find(isArticle);
// Anything that renders a page without a header bar is not one of the site's pages.
const navOf = (html) => one(html, /<nav aria-label="Site"[^>]*>([\s\S]*?)<\/nav>/g, 'header bar');
const hrefs = (html) => all(html, /<a [^>]*href="([^"]+)"/g).map(decode);
const ids = (html) => new Set(all(html, /\sid="([^"]+)"/g));

test('the noindex pages are exactly /404 and /check', () => {
  assert.deepEqual([...pages.keys()].filter((path) => noindex(pages.get(path))).toSorted(), ['/404', '/check']);
});

test('every indexable page has its own title, description and canonical URL, and one H1', () => {
  const titles = new Set(),
    descriptions = new Set();
  for (const path of indexable) {
    const html = pages.get(path);
    const title = titleOf(html);
    const description = meta(html, 'description');
    if (path === '/') assert.equal(title, HOME_TITLE);
    else assert.match(title, / - favseed$/, path);
    assert.ok(
      description.length >= 120 && description.length <= 160,
      `${path}: description is ${description.length} characters`,
    );
    assert.ok(!titles.has(title), `${path}: duplicate title`);
    assert.ok(!descriptions.has(description), `${path}: duplicate description`);
    titles.add(title);
    descriptions.add(description);
    assert.equal(one(html, /<link rel="canonical" href="([^"]+)"/g, 'canonical'), urlOf(path), path);
    assert.equal(meta(html, 'og:url'), urlOf(path), path);
    assert.equal(meta(html, 'og:title'), title, path);
    assert.equal(meta(html, 'og:description'), description, path);
    assert.equal(all(html, /<(h1)[\s>]/g).length, 1, `${path}: one H1`);
    // The generator's effort labels predate this check; every article page is held to it.
    if (path !== '/') assert.doesNotMatch(html, /\u2014/, `${path}: em dash in the page`);
  }
});

// The WebSite node lives on the homepage only, as Google's site-name docs ask; an article points
// at it by @id. Every other reference is defined on the page that makes it.
test('every JSON-LD graph parses and each @id reference is defined in the same graph or the homepage', () => {
  const website = `${SITE}/#website`;
  assert.ok(
    graphOf(pages.get('/'))['@graph'].some((node) => node['@id'] === website),
    '/: WebSite',
  );
  for (const path of indexable) {
    const { '@context': context, '@graph': graph } = graphOf(pages.get(path));
    assert.equal(context, 'https://schema.org', path);
    assert.ok(Array.isArray(graph), `${path}: @graph`);
    const defined = new Set([website, ...graph.map((node) => node['@id']).filter(Boolean)]);
    const references = [];
    const visit = (value) => {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') {
        const keys = Object.keys(value);
        if (keys.length === 1 && keys[0] === '@id') references.push(value['@id']);
        else Object.values(value).forEach(visit);
      }
    };
    graph.forEach((node) => Object.values(node).forEach(visit));
    for (const id of references) assert.ok(defined.has(id), `${path}: ${id} is referenced but not defined`);
  }
});

// The person as every cevdet.ch site other than cevdet.ch itself credits them: these four fields.
const person = {
  '@type': 'Person',
  '@id': 'https://cevdet.ch/#person',
  name: 'Cevdet Haran',
  url: 'https://cevdet.ch/',
};

test('the homepage graph describes the site and the source code, and nothing needing ratings', () => {
  const graph = graphOf(pages.get('/'))['@graph'];
  assert.deepEqual(
    graph.map((node) => node['@type']),
    ['WebSite', 'SoftwareSourceCode'],
  );
  const [website, code] = graph;
  assert.equal(website.url, `${SITE}/`);
  assert.deepEqual(website.publisher, person);
  assert.equal(code.codeRepository, 'https://github.com/cevdetch/favseed');
  assert.deepEqual(code.author, person);
  // The visible byline names the same person the markup credits.
  assert.match(pages.get('/'), /By <a href="https:\/\/cevdet\.ch\/">Cevdet Haran<\/a>/);
});

test('every page but the homepage is an article with a breadcrumb trail matching the one shown', () => {
  for (const path of articles) {
    const html = pages.get(path);
    const graph = graphOf(html)['@graph'];
    const article = graph.find(isArticle);
    assert.ok(article, `${path}: article`);
    assert.equal(article.url, urlOf(path), path);
    assert.deepEqual(article.author, person, path);
    assert.deepEqual(article.isPartOf, { '@id': `${SITE}/#website` }, path);
    const list = graph.find((node) => node['@type'] === 'BreadcrumbList');
    assert.ok(list, `${path}: BreadcrumbList`);
    const shown = one(html, /<nav aria-label="Breadcrumb"[^>]*>([\s\S]*?)<\/nav>/g, 'breadcrumb');
    const shownLinks = all(shown, /<a href="([^"]+)"/g).map((href) => urlOf(href));
    const items = list.itemListElement.map((item) => item.item);
    assert.deepEqual(items.slice(0, -1), shownLinks, `${path}: breadcrumb links`);
    assert.equal(items.at(-1), urlOf(path), `${path}: breadcrumb ends on the page`);
    assert.equal(items[0], `${SITE}/`, `${path}: breadcrumb starts at home`);
  }
});

test('every indexable page has the same header bar, and it links only indexable pages', () => {
  const bars = indexable.map((path) => navOf(pages.get(path)).replace(/ aria-current="[^"]*"/g, ''));
  assert.equal(new Set(bars).size, 1, 'the header bar differs between pages');
  const local = hrefs(bars[0]).filter((link) => link.startsWith('/'));
  assert.ok(local.length > 0, 'the header bar links no page of the site');
  for (const href of local) {
    assert.ok(indexable.includes(href), `header bar links ${href}, which is not an indexable page`);
  }
  // A section's link marks the section on its sub-pages, and the page itself on its own page.
  const current = (path) => all(navOf(pages.get(path)), /<a href="([^"]+)" aria-current="([^"]+)"/g);
  assert.match(navOf(pages.get('/docs')), /<a href="\/docs" aria-current="page"/);
  assert.match(navOf(pages.get('/docs/cli')), /<a href="\/docs" aria-current="true"/);
  assert.deepEqual(current('/docs/cli'), ['/docs'], 'one current link on /docs/cli');
});

test('the header bar lists the sections in the order the site promises', () => {
  const labels = all(navOf(pages.get('/')), /<a [^>]*>([^<]+)<\/a>/g);
  assert.deepEqual(labels, ['Generator', 'Docs', 'Guides', 'Compare', 'Benchmarks', 'GitHub']);
  // The flex layout ignores the whitespace; a text-only reader and a copy-paste do not.
  assert.doesNotMatch(navOf(pages.get('/')), /<\/a><a/, 'two header links with no whitespace between them');
});

test('/compare is an Article, not a TechArticle', () => {
  const graph = graphOf(pages.get('/compare'))['@graph'];
  assert.deepEqual(
    graph.filter(isArticle).map((node) => node['@type']),
    ['Article'],
  );
});

// The card holding the h2 with this id, and a table's body rows as the text of their cells.
const cardOf = (html, id) => new RegExp(`<h2 id="${id}">[\\s\\S]*?</section>`).exec(html)?.[0] ?? '';
const bodyRows = (html) =>
  all(/<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? '', /<tr>([\s\S]*?)<\/tr>/g).map((row) =>
    all(row, /<td[^>]*>([\s\S]*?)<\/td>/g).map((cell) => decode(textOf(cell)).trim()),
  );

// Numbers as /compare formats them.
const n = (value) => Math.round(value).toLocaleString('en-GB');
const ratio = ({ pass, scored }) => `${pass}/${scored}`;

test('/compare shows the benchmark numbers exactly as results.json holds them', () => {
  const results = JSON.parse(readFileSync(new URL('../../bench/compare/results.json', import.meta.url), 'utf8'));
  const html = pages.get('/compare');
  const group = results.summary.all;
  const features = bodyRows(cardOf(html, 'features'));
  const whole = bodyRows(cardOf(html, 'the-whole-set'));
  const like = bodyRows(cardOf(html, 'like-for-like'));
  assert.deepEqual(
    features.find((row) => row[0] === 'Files in the default set')?.slice(1),
    results.tools.map((tool) => String(group.tools[tool.id].files.max)),
  );
  assert.equal(whole.length, results.tools.length, 'one whole-set row per tool');
  assert.equal(like.length, results.tools.length, 'one like-for-like row per tool');
  results.tools.forEach((tool, i) => {
    const t = group.tools[tool.id];
    const perInput = t.totalMs / group.common.inputs;
    assert.deepEqual(
      whole[i].slice(1),
      [String(t.files.max), n(t.rasterBytes), n(t.svgBytes), n(t.otherBytes), n(perInput), n(t.coldMs)],
      `${tool.id}: whole set`,
    );
    const { 192: small, 512: large } = t.like.bytes;
    // favseed's resvg count, and in brackets the same count over the inputs every tool built a pair for.
    const common = likePassesOnCommon(results, tool.id, 'resvg');
    const resvg =
      common.scored === t.like.resvg.scored ? ratio(t.like.resvg) : `${ratio(t.like.resvg)} (${ratio(common)})`;
    assert.deepEqual(
      like[i].slice(1),
      [n(small), n(large), n(small + large), resvg, ratio(t.like.sharp)],
      `${tool.id}: like for like`,
    );
  });
  const text = decode(textOf(html)).replace(/\s+/g, ' ');
  const { agree, scored } = group.renderers;
  assert.ok(text.includes(`${agree} of the ${scored} inputs`), 'the renderer agreement');
  const misses = favseedMisses(results.inputs, ACCURACY_PCT);
  assert.ok(text.includes(`${misses.missed} of its ${misses.scored} like-for-like PNGs`), "favseed's misses");
});

// A guide is any page whose breadcrumb passes through the Guides hub, /outputs included.
export const guides = articles.filter((path) => {
  const shown = /<nav aria-label="Breadcrumb"[^>]*>([\s\S]*?)<\/nav>/.exec(pages.get(path))?.[1] ?? '';
  return path !== '/guides' && /href="\/guides"/.test(shown);
});

test('every guide links the generator and a docs page', () => {
  assert.ok(guides.includes('/outputs'), '/outputs sits under Guides');
  for (const path of guides) {
    const main = /<main>([\s\S]*)<\/main>/.exec(pages.get(path))[1];
    const links = hrefs(main);
    assert.ok(links.includes('/'), `${path} links the generator`);
    assert.ok(
      links.some((href) => href.startsWith('/docs')),
      `${path} links a docs page`,
    );
  }
});

test('an inline tag does not run into the word before or after it', () => {
  // Astro's compiler can drop a source line break that sits directly before an opening inline
  // tag or directly after a closing one, gluing two words together with no space (e.g.
  // "with<a href=...>" renders as "withfavseed"). Checked inside <main>, where every page's
  // prose lives.
  const glued = (html, re) => [...html.matchAll(re)].map((match) => match[0]);
  const beforeOpen = /[A-Za-z0-9](?=<(?:a|code|strong|em)[ >])/g;
  const afterClose = /<\/(?:a|code|strong|em)>(?=[A-Za-z0-9])/g;
  for (const path of indexable) {
    const main = /<main>([\s\S]*)<\/main>/.exec(pages.get(path))?.[1];
    if (!main) continue;
    assert.deepEqual(glued(main, beforeOpen), [], `${path}: a word runs into an opening tag`);
    assert.deepEqual(glued(main, afterClose), [], `${path}: a closing tag runs into a word`);
  }
});

test('pages other than the homepage ship no JavaScript', () => {
  for (const path of articles) {
    const html = pages.get(path);
    const scripts = all(html, /<script([^>]*)>/gi).filter(
      (attributes) => !/type="application\/ld\+json"/.test(attributes),
    );
    assert.deepEqual(scripts, [], `${path}: script elements`);
    assert.doesNotMatch(html, /rel="modulepreload"/, path);
  }
});

test('every section heading on an article page has a unique id', () => {
  for (const path of articles) {
    const headings = all(pages.get(path), /<h2([^>]*)>/g);
    assert.ok(headings.length > 0, `${path}: no h2`);
    const headingIds = headings.map((attributes) => /\sid="([^"]+)"/.exec(attributes)?.[1]);
    assert.ok(headingIds.every(Boolean), `${path}: an h2 without an id`);
    assert.equal(new Set(headingIds).size, headingIds.length, `${path}: duplicate h2 id`);
  }
});

// A link to /foo is served by foo.html, foo itself (a .txt, .md or image) or foo/index.html.
export const resolveLink = (href) => {
  const [path, fragment] = href.split('#');
  const target = path === '' || path === '/' ? '/' : path;
  if (pages.has(target)) return { html: pages.get(target), fragment };
  const file = join(dist, decodeURIComponent(target));
  if (existsSync(file) && statSync(file).isFile()) return { html: null, fragment };
  return null;
};

test('every internal link lands on a built file, and every fragment on an existing id', () => {
  for (const path of indexable) {
    const html = pages.get(path);
    for (const href of hrefs(html).filter((link) => link.startsWith('/') || link.startsWith('#'))) {
      const resolved = href.startsWith('#') ? { html, fragment: href.slice(1) } : resolveLink(href);
      assert.ok(resolved, `${path}: ${href} does not resolve`);
      if (resolved.fragment)
        assert.ok(resolved.html && ids(resolved.html).has(resolved.fragment), `${path}: ${href} has no target`);
    }
  }
});

test('every site link in the README lands on a built page and an existing anchor', () => {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  const links = [...readme.matchAll(/https:\/\/favseed\.cevdet\.ch(\/[^\s)>"]*)?/g)].map((match) => match[1] ?? '/');
  assert.ok(links.length >= 8, 'the README links the docs pages');
  for (const href of links) {
    const resolved = resolveLink(href);
    assert.ok(resolved, `README links ${href}, which the site does not build`);
    if (resolved.fragment)
      assert.ok(resolved.html && ids(resolved.html).has(resolved.fragment), `README: ${href} has no target`);
  }
});

test('the sitemap lists exactly the indexable pages', () => {
  const index = readFileSync(join(dist, 'sitemap-index.xml'), 'utf8');
  const listed = all(index, /<loc>([^<]+)<\/loc>/g).flatMap((loc) =>
    all(readFileSync(join(dist, new URL(loc).pathname), 'utf8'), /<loc>([^<]+)<\/loc>/g),
  );
  assert.deepEqual(listed.toSorted(), indexable.map(urlOf).toSorted());
});

test('robots.txt allows every crawler and names the sitemap', () => {
  const robots = readFileSync(join(dist, 'robots.txt'), 'utf8');
  assert.match(robots, /^User-agent: \*$/m);
  assert.match(robots, /^Allow: \/$/m);
  assert.doesNotMatch(robots, /Disallow/);
  assert.match(robots, new RegExp(`^Sitemap: ${SITE}/sitemap-index\\.xml$`, 'm'));
});

// The Markdown pages come from their sources: src/content/docs/cli.md is /docs/cli, and an
// index.md is its directory's page.
const content = fileURLToPath(new URL('../src/content/', import.meta.url));
const markdownPages = walk(content)
  .filter((file) => file.endsWith('.md'))
  .map(
    (file) =>
      '/' +
      relative(content, file)
        .split(sep)
        .join('/')
        .replace(/\.md$/, '')
        .replace(/\/?index$/, ''),
  )
  .toSorted();

test('the Guides hub links /outputs and every page of the guides collection', () => {
  const collection = markdownPages.filter((path) => path.startsWith('/guides/'));
  assert.ok(collection.length > 0, 'the guides collection has pages');
  const main = /<main>([\s\S]*)<\/main>/.exec(pages.get('/guides'))[1];
  const links = hrefs(main);
  for (const path of ['/outputs', ...collection]) assert.ok(links.includes(path), `/guides does not link ${path}`);
});

test('exactly the Markdown pages link a .md alternate', () => {
  assert.ok(markdownPages.includes('/docs'), 'the docs hub is a Markdown page');
  const linking = indexable.filter((path) => /<link rel="alternate" type="text\/markdown"/.test(pages.get(path)));
  assert.deepEqual(linking, markdownPages);
});

test('every Markdown page links its .md alternate, which exists, starts with the page heading and links absolutely', () => {
  for (const path of markdownPages) {
    const html = pages.get(path);
    const href = /<link rel="alternate" type="text\/markdown" href="([^"]+)"/.exec(html)[1];
    assert.equal(href, `${urlOf(path)}.md`, path);
    const markdown = readFileSync(join(dist, `${path}.md`), 'utf8');
    const heading = /<h1>([^<]*)<\/h1>/.exec(html)[1];
    assert.ok(markdown.startsWith(`# ${decode(heading)}\n`), `${path}.md starts with its heading`);
    assert.ok(!markdown.startsWith('---'), `${path}.md carries no frontmatter`);
    assert.doesNotMatch(markdown, /\]\(\//, `${path}.md links the site by absolute URL`);
  }
});

test('Markdown pages are drawn as cards: <main> holds only <section> elements', () => {
  for (const path of markdownPages) {
    const main = /<main>([\s\S]*)<\/main>/.exec(pages.get(path))[1].trim();
    // Removing every <section>…</section> (they do not nest) must leave nothing behind.
    assert.match(main, /^<section>/, path);
    assert.equal(main.replace(/<section>[\s\S]*?<\/section>/g, '').trim(), '', `${path}: content outside a card`);
  }
});

test('llms.txt links every indexable page once: Markdown pages by their .md alternate', () => {
  const text = readFileSync(join(dist, 'llms.txt'), 'utf8');
  assert.match(text, /^# favseed\n\n> /);
  const links = [...text.matchAll(/\]\((https:\/\/favseed\.cevdet\.ch\/[^)]*)\)/g)].map((match) => match[1]);
  const listed = links
    .map((href) => new URL(href).pathname.replace(/\.md$/, ''))
    .map((path) => (path === '' ? '/' : path));
  const pagesListed = listed.filter((path) => pages.has(path));
  assert.deepEqual([...new Set(pagesListed)].toSorted(), indexable, 'llms.txt lists exactly the indexable pages');
  assert.equal(new Set(pagesListed).size, pagesListed.length, 'a page is listed twice');
  for (const href of links) {
    const path = new URL(href).pathname;
    if (path.endsWith('.md')) assert.ok(existsSync(join(dist, path)), `${href} does not exist`);
    else if (pages.has(path === '/' ? '/' : path))
      assert.ok(!markdownPages.includes(path), `${href} should link the .md alternate`);
  }
});

test('llms-full.txt holds every Markdown page in full', () => {
  const text = readFileSync(join(dist, 'llms-full.txt'), 'utf8');
  for (const path of markdownPages) {
    const markdown = readFileSync(join(dist, `${path}.md`), 'utf8');
    assert.ok(text.includes(markdown.trim()), `${path} is missing from llms-full.txt`);
  }
  assert.doesNotMatch(text, /\]\(\//, 'llms-full.txt links the site by absolute URL');
});

const site = fileURLToPath(new URL('..', import.meta.url));
const git = (...args) =>
  execFileSync('git', args, { cwd: site, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
// Without git, or in a shallow clone, the build leaves the dates out, so there is nothing to check.
let shallow;
try {
  shallow = git('rev-parse', '--is-shallow-repository') === 'true' && 'shallow clone';
} catch {
  shallow = 'no git repository';
}

test('the sitemap dates every page from git, unless the clone is shallow', { skip: shallow }, () => {
  const xml = readFileSync(join(dist, 'sitemap-0.xml'), 'utf8');
  const entries = [...xml.matchAll(/<url>([\s\S]*?)<\/url>/g)].map((match) => match[1]);
  assert.equal(entries.length, indexable.length);
  for (const entry of entries) {
    const lastmod = /<lastmod>([^<]+)<\/lastmod>/.exec(entry)?.[1];
    assert.ok(lastmod, `no lastmod in ${entry}`);
    assert.ok(Date.parse(lastmod) <= Date.now(), `${lastmod} is in the future`);
  }
});

test(
  'every article is dated from git, matching its sitemap lastmod, unless the clone is shallow',
  { skip: shallow },
  () => {
    const xml = readFileSync(join(dist, 'sitemap-0.xml'), 'utf8');
    const lastmods = new Map(
      [...xml.matchAll(/<loc>([^<]+)<\/loc><lastmod>([^<]+)<\/lastmod>/g)].map((match) => [match[1], match[2]]),
    );
    for (const path of articles) {
      const article = articleOf(path);
      assert.ok(article.datePublished && article.dateModified, `${path}: article dates`);
      assert.ok(article.datePublished <= article.dateModified, `${path}: published after modified`);
      assert.equal(article.dateModified, lastmods.get(urlOf(path)), `${path}: dateModified and lastmod differ`);
    }
  },
);

test('an article is published on the first commit of its own source file', { skip: shallow }, () => {
  for (const path of articles) {
    const article = articleOf(path);
    const [own] = pageSources(path);
    assert.ok(own, `${path}: no source file`);
    const first = git('log', '--follow', '--format=%cI', '--', own).split('\n').at(-1);
    assert.equal(article.datePublished, new Date(first).toISOString(), `${path}: datePublished`);
  }
});

// The first line of sw.js is the lists the build wrote; the rest is site/src/sw/sw.js verbatim.
const offline = () => {
  const [first] = readFileSync(join(dist, 'sw.js'), 'utf8').split('\n', 1);
  return JSON.parse(first.replace(/^self\.FAVSEED_OFFLINE = /, '').replace(/;$/, ''));
};

test('sw.js precaches every indexable page and the 404, and names only built files', () => {
  const { pages: listed, engines } = offline();
  for (const path of [...indexable, '/404']) assert.ok(listed.includes(path), `${path} is not precached`);
  for (const url of [...listed, ...engines.threaded, ...engines.compatibility]) {
    if (!url.startsWith('/_astro/') && !url.includes('.')) continue; // a page path, checked above
    assert.ok(existsSync(join(dist, url)), `${url} is listed but not built`);
  }
  assert.ok(engines.threaded.some((u) => /image\.wasm32-wasi-/.test(u)));
  assert.ok(engines.compatibility.some((u) => /image\.wasm32-wasip1-/.test(u)));
});

test('version.json names the engine and version sw.js carries', () => {
  const { engineHash, version } = offline();
  assert.deepEqual(JSON.parse(readFileSync(join(dist, 'version.json'), 'utf8')), { engine: engineHash, version });
});

test('_headers serves sw.js and version.json uncached', () => {
  const headers = readFileSync(join(dist, '_headers'), 'utf8');
  for (const path of ['/sw.js', '/version.json']) {
    assert.match(headers, new RegExp(`^${path.replace('.', '\\.')}\\n  Cache-Control: no-cache$`, 'm'), path);
  }
});

test('the manifest has an id and the homepage lede as its description', () => {
  const manifest = JSON.parse(readFileSync(join(dist, 'site.webmanifest'), 'utf8'));
  assert.equal(manifest.id, '/');
  assert.match(pages.get('/'), new RegExp(`<p>${manifest.description.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</p>`));
});

test('sw.js stays within its budget', () => {
  const LIMIT = 3328; // gzip; measured 3128 B on 2026-11-20
  const size = gzipSync(readFileSync(join(dist, 'sw.js'))).length;
  assert.ok(size <= LIMIT, `sw.js is ${size} B gzip, over ${LIMIT} B`);
});
