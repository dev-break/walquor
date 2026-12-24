// Checks the translations of the documentation in apps/site/translations.
//   node scripts/translations.mjs                    check all; older translations are listed, but do not fail
//   node scripts/translations.mjs --stamp <file>...  record that these translations match the current English text
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

const LANGUAGES = ['ru', 'kk'];
const root = 'apps/site/translations';
const read = (f) => readFileSync(f, 'utf8');
const hash = (f) => createHash('sha256').update(read(f)).digest('hex').slice(0, 12);
const sources = [
  ...readdirSync('docs', { recursive: true })
    .filter((f) => f.endsWith('.md'))
    .map((f) => `docs/${f}`)
    .sort(),
  'CHANGELOG.md',
];

if (process.argv[2] === '--stamp') {
  for (const f of process.argv.slice(3)) {
    const source = f.replace(/^.*translations\/[a-z]+\//, '');
    const line = `source: ${hash(source)}`;
    const text = read(f);
    const front = text.startsWith('---\n') ? text : `---\n---\n\n${text}`;
    writeFileSync(
      f,
      /^source: .*$/m.test(front.split('\n---')[0])
        ? front.replace(/^source: .*$/m, line)
        : front.replace('\n---', `\n${line}\n---`),
    );
  }
}

const count = (list) => {
  const m = new Map();
  for (const x of list) m.set(x, (m.get(x) ?? 0) + 1);
  return m;
};
/** What is missing in b and what is new in b, as a readable text. */
const difference = (a, b) => {
  const [x, y] = [count(a), count(b)];
  const out = [];
  for (const k of new Set([...x.keys(), ...y.keys()])) {
    const d = (y.get(k) ?? 0) - (x.get(k) ?? 0);
    if (d) out.push(`${d > 0 ? '+' : ''}${d} ${JSON.stringify(k)}`);
  }
  return out.slice(0, 8).join(', ');
};
const parts = (text) => {
  const [, front = '', body] = /^(?:---\n([\s\S]*?)\n?---\n)?([\s\S]*)$/.exec(text);
  const blocks = [];
  const prose = body
    .replace(/^( *)(```|~~~)[^\n]*\n[\s\S]*?^\1\2 *$/gm, (b) => {
      // Comments may be translated.
      blocks.push(b.replace(/(^|\s)(#|\/\/|--)\s.*$/gm, '$1').replace(/[ \t]+$/gm, ''));
      return '';
    })
    .replace(/<!--[\s\S]*?-->/g, '');
  const code = [];
  const plain = prose.replace(/(`+)(.+?)\1/g, (_, _q, c) => {
    code.push(c);
    return ' ';
  });
  const urls = [...plain.matchAll(/\]\(([^)\s]+)\)|<(https?:[^>]+)>/g)].map((m) => m[1] ?? m[2]);
  const text2 = plain.replace(/\]\([^)]*\)|<https?:[^>]+>/g, ' ');
  return {
    front: Object.fromEntries(
      front
        .split('\n')
        .filter(Boolean)
        .map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]),
    ),
    blocks,
    code,
    urls,
    headings: [...prose.matchAll(/^(#+) /gm)].map((m) => m[1].length),
    rows: [...prose.matchAll(/^ *\|.*$/gm)].map((m) => m[0].replace(/\\\||`[^`]*`/g, '').split('|').length),
    items: [...prose.matchAll(/^ *([-*]|\d+\.) /gm)].map((m) => (/\d/.test(m[1]) ? '1.' : '-')),
    numbers: [...text2.replace(/(\d)[.,\u00a0\u202f](?=\d)/g, '$1').matchAll(/\d+/g)].map((m) => m[0]),
  };
};

let failed = 0;
let older = 0;
for (const language of LANGUAGES)
  for (const source of sources) {
    const file = `${root}/${language}/${source}`;
    const problems = [];
    if (!existsSync(file)) problems.push('missing');
    else {
      const b = parts(read(file));
      if (!b.front.source) problems.push('has no source stamp, run with --stamp');
      else if (b.front.source !== hash(source)) {
        older++;
        console.log(`older    ${file}`);
        continue;
      }
      const a = parts(read(source));
      for (const k of ['order', 'section'])
        if (a.front[k] !== b.front[k]) problems.push(`front matter: ${k} differs`);
      for (const k of ['title', 'description'])
        if (a.front[k] && !b.front[k]) problems.push(`front matter: ${k} is missing`);
      if (a.headings.join() !== b.headings.join())
        problems.push(`headings ${a.headings} became ${b.headings}`);
      if (a.rows.join() !== b.rows.join()) problems.push(`table rows ${a.rows} became ${b.rows}`);
      if (a.items.length !== b.items.length)
        problems.push(`${a.items.length} list items became ${b.items.length}`);
      a.blocks.forEach((x, i) => {
        if (x !== b.blocks[i]) problems.push(`code block ${i + 1} differs`);
      });
      if (a.blocks.length !== b.blocks.length) problems.push('number of code blocks differs');
      for (const [name, k] of [
        ['inline code', 'code'],
        ['links', 'urls'],
        ['numbers', 'numbers'],
      ]) {
        const d = difference(a[k], b[k]);
        if (d) problems.push(`${name}: ${d}`);
      }
      const letters = language === 'kk' ? /[әғқңөұүһі]/i : /[а-яё]/i;
      if (!letters.test(read(file))) problems.push(`does not look like ${language}`);
    }
    for (const p of problems) console.log(`PROBLEM  ${file}: ${p}`);
    failed += problems.length;
  }
console.log(
  `${sources.length} texts in ${LANGUAGES.length} languages: ${failed} problems, ${older} older than the English text`,
);
process.exit(failed ? 1 : 0);
