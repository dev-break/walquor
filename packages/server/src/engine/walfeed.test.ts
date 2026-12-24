import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WalFeed } from './walfeed.ts';

describe('serving WAL to a recovering PostgreSQL', () => {
  let dir: string;
  let feed: WalFeed;
  const names = ['000000010000000000000009', '00000001000000000000000A'];
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'walquor-feed-'));
    const items = [...names, '00000002.history'].map((name) => ({ name, sha256: '', sources: [] }));
    feed = new WalFeed(join(dir, 'feed'), items, {
      stores: new Map(),
      identityFile: '',
      signal: new AbortController().signal,
    });
    await feed.start();
    for (const name of names) await writeFile(join(feed.dir, 'ready', name), name);
  });
  after(async () => {
    await feed.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const fetchFile = (name: string, to: string) =>
    new Promise((resolve) => {
      spawn(join(feed.dir, 'fetch.sh'), [name, to], { stdio: 'ignore' }).on('exit', resolve);
    });

  // PostgreSQL ends the recovery normally at a code below 126, and stops with an error above it.
  it('reports a file outside the plan as the end of the archive', async () => {
    assert.equal(await fetchFile('00000001000000000000000B', join(dir, 'x')), 1);
  });
  it('does not present a failed copy as the end of the archive', async () => {
    assert.equal(await fetchFile(names[1]!, join(dir, 'no such directory', 'x')), 200);
    assert.equal(feed.readToEnd, false);
  });
  it('knows whether PostgreSQL has read the plan to its last segment', async () => {
    assert.equal(await fetchFile(names[0]!, join(dir, 'x')), 0);
    assert.equal(feed.readToEnd, false);
    assert.equal(await fetchFile(names[1]!, join(dir, 'x')), 0);
    assert.equal(await readFile(join(dir, 'x'), 'utf8'), names[1]);
    assert.equal(feed.readToEnd, true);
  });
});
