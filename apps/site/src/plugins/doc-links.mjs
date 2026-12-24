import { dirname, posix } from 'node:path';

/** The same Markdown files are read on GitHub. Relative links to .md files become site routes here. */
export function docLinks() {
  return (tree, file) => {
    const rel = file.path?.split('/docs/').pop() ?? '';
    const walk = (n) => {
      if (n.type === 'link' && !/^[a-z]+:|^#|^\//i.test(n.url)) {
        const m = /^(.*)\.md(#.*)?$/.exec(n.url);
        if (m) n.url = `/docs/${posix.normalize(posix.join(dirname(rel), m[1]))}/${m[2] ?? ''}`;
      }
      if (n.type === 'image' && n.url.startsWith('assets/')) n.url = `/img/${n.url.slice(7)}`;
      n.children?.forEach(walk);
    };
    walk(tree);
  };
}
