/** All text of the website's own pages. A translation is a second file with the same shape. */
export const en = {
  tagline: 'Every backup. A proven recovery.',
  lead: 'Walquor protects PostgreSQL and proves it. It takes backups, archives every change, and regularly restores the result into an isolated server to check that your data is really there.',
  nav: { docs: 'Docs', architecture: 'Architecture', results: 'Results', github: 'GitHub' },
  start: 'Get started',
  problemTitle: 'A backup that ended without an error is not yet a recovery',
  problem: [
    'Backup jobs report that they have finished. They do not report that a file was damaged later, that a piece of the write-ahead log is missing, or that nobody has the key any more. Most teams find out on the worst possible day.',
    'Walquor keeps two states apart: created and verified. A backup becomes verified only after Walquor has restored it, started PostgreSQL on it and run your checks.',
  ],
  features: [
    [
      'Any moment, not just last night',
      'Continuous WAL archiving lets you choose the second before the mistake. The timeline shows only moments that stored data can prove. Gaps stay visible.',
    ],
    [
      'Nothing to install on the database',
      'Workers use the standard replication protocol. All you need is a role and a line in pg_hba.conf. pgBackRest is available for very large systems.',
    ],
    [
      'A dead worker costs nothing',
      'PostgreSQL may discard WAL only after storage has confirmed it, not when a worker has received it. Another worker continues at the same position.',
    ],
    [
      'Damage is found and repaired',
      'Every copy is checked against its checksum. If one storage returns bad data, the recovery uses the other, and the damaged copy is replaced.',
    ],
    [
      'Encrypted before it leaves',
      'Backups use the open age format. Creating them needs only a public key. With the recovery kit, standard tools can open them without Walquor.',
    ],
    [
      'From one VPS to many sites',
      'One container is enough to start. Later, add servers behind a load balancer and workers in other networks. PostgreSQL is the only dependency.',
    ],
  ],
  howTitle: 'What happens during a verification',
  how: [
    'Read the backup from one storage and compare every checksum',
    'Decrypt it and combine incremental parts',
    'Start PostgreSQL of the same version, isolated from the network',
    'Replay the write-ahead log to the latest point',
    'Read the catalogs of every database and run your SQL checks',
    'Record how long it took, then delete everything',
  ],
  howNote: 'The measured time is your real RTO, not a promise from a data sheet.',
  modesTitle: 'Choose how to back up',
  modes: [
    ['', 'Logical', 'Physical', 'pgBackRest'],
    ['Any moment in time', 'No', 'Yes', 'Yes'],
    ['Software on the database host', 'None', 'None', 'pgBackRest'],
    ['Unit', 'Single database', 'Whole cluster', 'Whole cluster'],
    ['Incremental', 'No', 'PostgreSQL 17+', 'Yes'],
    ['Move to a newer version', 'Yes', 'No', 'No'],
  ],
  tryTitle: 'Break something first',
  try: 'The Disaster Recovery Lab gives you a real database to damage, and Walquor to get it back. It runs on your machine with one command.',
  honestTitle: 'Before you rely on it',
  honest:
    'Version 0.1 is a first release. It is tested against real failures, but it has no history in production and no external audit. Run it next to your current backups until it has earned your trust.',
  limits: 'Known limitations',
};
export type Strings = typeof en;
