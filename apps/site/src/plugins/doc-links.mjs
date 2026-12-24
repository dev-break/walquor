import { existsSync, readFileSync } from 'node:fs';
import { dirname, posix } from 'node:path';
import GithubSlugger from 'github-slugger';
import { splitFences } from './fences.mjs';

/** Addresses of the headings of an English document, in order. */
function anchors(file) {
  const slugger = new GithubSlugger();
  const { prose } = splitFences(readFileSync(file, 'utf8'));
  return prose
    .split('\n')
    .filter((line) => /^#+ /.test(line))
    .map((line) => slugger.slug(line.slice(line.indexOf(' ') + 1).replaceAll(/[`*]/g, '')));
}

/**
 * The same Markdown files are read on GitHub. Relative links to .md files become site routes here.
 * A translation gets the anchors of the English text, so that links work in every language.
 */
export function docLinks() {
  return (tree, file) => {
    const path = file.path ?? '';
    const rel = path.split('/docs/').pop();
    const translated = /^(.*)\/apps\/site\/translations\/([a-z]+)\/docs\//.exec(path);
    const source = translated && `${translated[1]}/docs/${rel}`;
    const ids = source && existsSync(source) ? anchors(source) : null;
    let heading = 0;
    const walk = (n) => {
      if (ids && n.type === 'heading') {
        const id = ids[heading++];
        if (id) n.data = { ...n.data, hProperties: { ...n.data?.hProperties, id } };
      }
      if (n.type === 'link' && !/^[a-z]+:|^#|^\//i.test(n.url)) {
        const m = /^(.*)\.md(#.*)?$/.exec(n.url);
        if (m)
          n.url = `${translated ? `/${translated[2]}` : ''}/docs/${posix.normalize(posix.join(dirname(rel), m[1]))}/${m[2] ?? ''}`;
      }
      if (n.type === 'image' && n.url.startsWith('assets/')) n.url = `/img/${n.url.slice(7)}`;
      n.children?.forEach(walk);
    };
    walk(tree);
  };
}
