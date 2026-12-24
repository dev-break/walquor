/** Separates the code blocks of a Markdown text from the rest, line by line. */
export function splitFences(text) {
  const prose = [];
  const blocks = [];
  let fence = null;
  for (const line of text.split('\n')) {
    const mark = line.trimEnd();
    if (fence) {
      blocks.at(-1).push(line);
      if (mark === fence) fence = null;
      continue;
    }
    const open = /^ *(?:```|~~~)/.exec(line);
    if (open) {
      fence = open[0];
      blocks.push([line]);
    } else prose.push(line);
  }
  return { prose: prose.join('\n'), blocks: blocks.map((b) => b.join('\n')) };
}
