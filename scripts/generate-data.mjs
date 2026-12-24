// Fills a PostgreSQL database with synthetic clinic data of a given size.
// Usage: node scripts/generate-data.mjs <connection-url> <GiB> [parallel=6]
//
// Values are chosen so that the data compresses like ordinary business data (about 3:1 with zstd),
// not like repeated padding: random identifiers, numbers, timestamps and notes from a 4,000-word vocabulary.
// Up to 1 GiB is generated from scratch. Larger sizes reuse the notes of those rows with new identifiers,
// values and times; the repetitions are hundreds of megabytes apart, far outside zstd's window at the levels
// used here, so they do not improve compression.
import pg from 'pg';

export async function generate(url, gib, parallel = 6, say = console.log) {
  const open = async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query('set synchronous_commit = off; set jit = off');
    return c;
  };
  const a = await open();
  await a.query(`create table if not exists patients(id bigint primary key, uid uuid not null, name text not null, born date not null, phone text not null);
    create table if not exists results(id bigserial, patient_id bigint not null, taken_at timestamptz not null, code text not null, value numeric(10,3) not null, unit text not null, device uuid not null, note text not null);
    create table if not exists vocabulary as select i, substr(translate(encode(sha256(i::text::bytea), 'base64'), '+/=0123456789', ''), 1, 3 + i % 8) as w from generate_series(1, 4000) i`);
  await a.query(
    "insert into patients select i, gen_random_uuid(), 'Synthetic Person ' || i, date '1935-01-01' + (random() * 30000)::int, '+7000' || (1000000 + random() * 8999999)::int from generate_series(1, 200000) i on conflict do nothing",
  );
  const target = gib * 1024 ** 3;
  // The primary key is built afterwards and adds roughly 7 %.
  const heap = target * 0.93;
  const size = async (c) => Number((await c.query("select pg_table_size('results') as s")).rows[0].s);
  const t0 = Date.now();
  let last = 0;
  const progress = async (c) => {
    if (Date.now() - last < 15000) return;
    last = Date.now();
    say(`${((await size(c)) / 1024 ** 3).toFixed(2)} GiB after ${Math.round((Date.now() - t0) / 1000)} s`);
  };
  const fill = (limit, statement) =>
    Promise.all(
      Array.from({ length: parallel }, async (_, n) => {
        const c = await open();
        while ((await size(c)) < limit) {
          await c.query(...statement(n));
          await progress(c);
        }
        await c.end();
      }),
    );
  const columns = `1 + (random() * 199999)::int, now() - random() * interval '900 days', (array['HGB','GLU','CRE','ALT','AST','TSH','WBC','PLT'])[1 + (random() * 7)::int], (random() * 500)::numeric(10,3), (array['g/L','mmol/L','U/L','mIU/L'])[1 + (random() * 3)::int], gen_random_uuid()`;
  await fill(Math.min(heap, 1024 ** 3), () => [
    `with v as materialized (select array_agg(w) as a from vocabulary)
    insert into results(patient_id, taken_at, code, value, unit, device, note)
    select ${columns}, (select string_agg(v.a[1 + (random() * 3999)::int + 0 * g], ' ') from generate_series(1, 14 + (i % 9)) g) from v, generate_series(1, 40000) i`,
  ]);
  const pages = Number((await a.query("select pg_relation_size('results') / 8192 as p")).rows[0].p);
  const slice = Math.floor(pages / parallel);
  await fill(heap, (n) => [
    `insert into results(patient_id, taken_at, code, value, unit, device, note) select ${columns}, note from results where ctid >= format('(%s,0)', $1::bigint)::tid and ctid < format('(%s,0)', $2::bigint)::tid`,
    [n * slice, (n + 1) * slice],
  ]);
  say('Building the primary key');
  await a.query("set maintenance_work_mem = '1GB'; alter table results add primary key (id)");
  await a.query('vacuum (analyze) results');
  await a.query('checkpoint');
  const bytes = Number((await a.query('select pg_database_size(current_database()) as s')).rows[0].s);
  const rows = Number((await a.query('select count(*) as n from results')).rows[0].n);
  await a.end();
  say(`Done: ${(bytes / 1024 ** 3).toFixed(2)} GiB, ${rows} rows, ${Math.round((Date.now() - t0) / 1000)} s`);
  return { bytes, rows };
}
if (import.meta.url === `file://${process.argv[1]}`)
  await generate(process.argv[2], Number(process.argv[3]), Number(process.argv[4] ?? 6));
