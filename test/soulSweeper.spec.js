'use strict';

const {SQLite} = require('xcraft-core-book');
const SoulSweeper = require('../lib/soulSweeper.js');
const {expect} = require('chai');

const dbName = 'cms'; /* without .db */
const dbLocation = __dirname; /* just the directory */

/* To run these tests
 * 1. extract cms.db.lzma
 * 2. remove 'skip' on describe()
 */

describe.skip('xcraft.cryo.soulSweeper', function () {
  this.timeout(20000);

  it('sweepByCount', function () {
    const sqlite = new SQLite(dbLocation);
    sqlite.open(dbName, '', {});

    try {
      let changes = 0;
      const handle = sqlite.getHandle(dbName)();
      const soulSweeper = new SoulSweeper(handle, dbName);
      changes = soulSweeper.sweepByCount(1, true);
      expect(changes).to.be.equal(228127);
      changes = soulSweeper.sweepByCount(2, true);
      expect(changes).to.be.equal(54032);
      changes = soulSweeper.sweepByCount(3, true);
      expect(changes).to.be.equal(42817);
      changes = soulSweeper.sweepByCount(4, true);
      expect(changes).to.be.equal(34499);
      changes = soulSweeper.sweepByCount(10, true);
      expect(changes).to.be.equal(962);
      changes = soulSweeper.sweepByCount(20, true);
      expect(changes).to.be.equal(168);
      changes = soulSweeper.sweepByCount(30, true);
      expect(changes).to.be.equal(80);
      changes = soulSweeper.sweepByCount(60, true);
      expect(changes).to.be.equal(20);
    } finally {
      sqlite.close(dbName);
    }
  });

  it('sweepByDatetime', function () {
    const sqlite = new SQLite(dbLocation);
    sqlite.open(dbName, '', {});

    try {
      let changes = 0;
      const handle = sqlite.getHandle(dbName)();
      const soulSweeper = new SoulSweeper(handle, dbName);
      changes = soulSweeper.sweepByDatetime('2025-09-25', true);
      expect(changes).to.be.equal(2303);
      changes = soulSweeper.sweepByDatetime('2025-10-01', true);
      expect(changes).to.be.equal(13239);
      changes = soulSweeper.sweepByDatetime('2025-10-10', true);
      expect(changes).to.be.equal(27872);
      changes = soulSweeper.sweepByDatetime('2025-10-20', true);
      expect(changes).to.be.equal(39887);
      changes = soulSweeper.sweepByDatetime('2025-11-01', true);
      expect(changes).to.be.equal(59433);
    } finally {
      sqlite.close(dbName);
    }
  });

  it('likeSweepForDays', function () {
    const fse = require('fs-extra');
    const path = require('node:path');

    const _dbName = dbName + '.test';

    function before() {
      fse.copyFileSync(
        path.join(dbLocation, dbName + '.db'),
        path.join(dbLocation, _dbName + '.db')
      );
      const sqlite = new SQLite(dbLocation);
      sqlite.open(_dbName, '', {});
      return sqlite;
    }

    function after(sqlite) {
      sqlite.close(_dbName);
      fse.removeSync(path.join(dbLocation, _dbName + '.db'));
    }

    const datetimes = [
      ['2025-09-25', 10, 3265],
      ['2025-10-01', 7, 25328],
      ['2025-10-10', 4, 46753],
      ['2025-10-20', 3, 54584],
      ['2025-11-01', 9, 59433],
    ];

    for (const [datetime, max, _changes] of datetimes) {
      const sqlite = before();
      try {
        let changes = 0;
        const handle = sqlite.getHandle(_dbName)();
        const soulSweeper = new SoulSweeper(handle, _dbName);
        changes = soulSweeper.sweepByCount(max, false);
        changes += soulSweeper.sweepByDatetime(datetime, false);
        expect(changes).to.be.equal(_changes);
      } finally {
        after(sqlite);
      }
    }
  });
});

describe('xcraft.cryo.soulSweeper (unit)', function () {
  const chkp = 'testCryoCheckpoint-testCryoCheckpoint@main';

  function createDB() {
    const sqlite = new SQLite(dbLocation);
    sqlite.open(
      ':memory:',
      `
        CREATE TABLE actions (
          rowid INTEGER PRIMARY KEY,
          goblin TEXT,
          type TEXT,
          commitId TEXT,
          timestamp TEXT
        )
      `,
      {
        insert: `
          INSERT INTO actions (goblin, type, commitId, timestamp)
          VALUES ($goblin, $type, $commitId, $timestamp)
       `,
      }
    );
    return sqlite.getHandle(':memory:')();
  }

  function insert(db, rows) {
    const stmt = db.prepare(
      `INSERT INTO actions (goblin, type, commitId, timestamp)
       VALUES ($goblin, $type, $commitId, $timestamp)`
    );
    for (const row of rows) {
      stmt.run(row);
    }
  }

  describe('sweepByCount', function () {
    it('sweepByCount(2) keeps the 2 latest persists per goblin', function () {
      const db = createDB();
      insert(db, [
        {goblin: 'a', type: 'persist', commitId: 'c1', timestamp: '2025-01-01'},
        {goblin: 'a', type: 'create', commitId: 'c2', timestamp: '2025-01-02'},
        {goblin: 'a', type: 'persist', commitId: 'c3', timestamp: '2025-01-03'},
        {goblin: 'a', type: 'persist', commitId: 'c4', timestamp: '2025-01-04'},
        {goblin: 'a', type: 'persist', commitId: 'c5', timestamp: '2025-01-05'},
        {goblin: 'b', type: 'persist', commitId: 'c6', timestamp: '2025-01-01'},
        {goblin: 'b', type: 'persist', commitId: 'c7', timestamp: '2025-01-02'},
      ]);

      const sweeper = new SoulSweeper(db, 'test');
      sweeper.sweepByCount(2, false);

      const remaining = db
        .prepare(
          `SELECT goblin, COUNT(*) as cnt FROM actions
         WHERE type = 'persist' AND commitId IS NOT NULL
         GROUP BY goblin`
        )
        .all();

      for (const {goblin, cnt} of remaining) {
        expect(
          cnt,
          `goblin ${goblin} should have at most 2 persists`
        ).to.be.lte(2);
      }

      /* Goblin 'a' had 4 persists → must have exactly 2 */
      const a = remaining.find((r) => r.goblin === 'a');
      expect(a.cnt).to.equal(2);

      /* Goblin 'b' had 2 persists → keep all */
      const b = remaining.find((r) => r.goblin === 'b');
      expect(b.cnt).to.equal(2);
    });

    it('sweepByCount keeps intermediate actions between retained persists', function () {
      const db = createDB();
      /* persist1 → update → update → persist2 (keep) → update (keep) → persist3 (keep) */
      insert(db, [
        {goblin: 'a', type: 'persist', commitId: 'c1', timestamp: '2025-01-01'},
        {goblin: 'a', type: 'update', commitId: null, timestamp: '2025-01-02'},
        {goblin: 'a', type: 'update', commitId: null, timestamp: '2025-01-02'},
        {goblin: 'a', type: 'persist', commitId: 'c3', timestamp: '2025-01-03'},
        {goblin: 'a', type: 'update', commitId: null, timestamp: '2025-01-04'},
        {goblin: 'a', type: 'persist', commitId: 'c5', timestamp: '2025-01-05'},
      ]);

      const sweeper = new SoulSweeper(db, 'test');
      sweeper.sweepByCount(2, false);

      const remaining = db
        .prepare(`SELECT type FROM actions ORDER BY rowid`)
        .all();
      /* persist1 and its intermediate updates are removed
       * persist3, update between 2 and 3, persist5 stay here
       */
      const types = remaining.map((r) => r.type);
      expect(types).to.deep.equal(['persist', 'update', 'persist']);
    });

    it('withCommits=false sweeps uncommitted persists too', function () {
      const db = createDB();
      insert(db, [
        {goblin: 'a', type: 'persist', commitId: null, timestamp: '2025-01-01'},
        {goblin: 'a', type: 'persist', commitId: null, timestamp: '2025-01-02'},
        {goblin: 'a', type: 'persist', commitId: 'c3', timestamp: '2025-01-03'},
      ]);

      const sweeperWith = new SoulSweeper(db, 'test', true);
      const sweeperWithout = new SoulSweeper(db, 'test', false);

      /* With withCommits=true: only c3 is "persist+commitId", nothing to sweep for count=2 */
      expect(sweeperWith.sweepByCount(2, true)).to.equal(0);
      /* Without: 3 persists are visible, 1 sweepable for count=2 */
      expect(sweeperWithout.sweepByCount(2, true)).to.equal(1);
    });

    it('sweepByCount throws for count < 1 or > 100', function () {
      const db = createDB();
      const sweeper = new SoulSweeper(db, 'test');
      expect(() => sweeper.sweepByCount(0)).to.throw();
      expect(() => sweeper.sweepByCount(101)).to.throw();
      expect(() => sweeper.sweepByCount(1)).not.to.throw();
      expect(() => sweeper.sweepByCount(100)).not.to.throw();
    });

    it('sweepByCount on empty DB returns 0', function () {
      const db = createDB();
      const sweeper = new SoulSweeper(db, 'test');
      expect(sweeper.sweepByCount(4, false)).to.equal(0);
    });

    it('sweepByCount when goblin has fewer persists than count keeps all', function () {
      const db = createDB();
      insert(db, [
        {goblin: 'a', type: 'persist', commitId: 'c1', timestamp: '2025-01-01'},
      ]);
      const sweeper = new SoulSweeper(db, 'test');
      expect(sweeper.sweepByCount(4, false)).to.equal(0);
      expect(db.prepare(`SELECT COUNT(*) as n FROM actions`).get().n).to.equal(
        1
      );
    });

    it('sweepByCount removes a leading update once the threshold exists', function () {
      const db = createDB();
      insert(db, [
        {goblin: 'a', type: 'update', commitId: null, timestamp: '2025-01-01'},
        {goblin: 'a', type: 'persist', commitId: 'c1', timestamp: '2025-01-02'},
        {goblin: 'a', type: 'persist', commitId: 'c2', timestamp: '2025-01-03'},
      ]);
      const sweeper = new SoulSweeper(db, 'test');

      /* count=3: no threshold, the leading update stays */
      expect(sweeper.sweepByCount(3, false)).to.equal(0);
      /* count=2: threshold = c1 (rowid 2), the update (rowid 1) is removed */
      expect(sweeper.sweepByCount(2, false)).to.equal(1);
    });
  });

  describe('sweepForDays', function () {
    const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString();

    /* rowid: 1  2  3  4  5  6  7  8  9
     * type:  P  u  P  u  P  P  u  P  P
     * age:   60 59 50 49 40 20 19 10 1  (days)
     */
    function seed(db) {
      insert(db, [
        {goblin: 'a', type: 'persist', commitId: 'c1', timestamp: daysAgo(60)},
        {goblin: 'a', type: 'update', commitId: null, timestamp: daysAgo(59)},
        {goblin: 'a', type: 'persist', commitId: 'c2', timestamp: daysAgo(50)},
        {goblin: 'a', type: 'update', commitId: null, timestamp: daysAgo(49)},
        {goblin: 'a', type: 'persist', commitId: 'c3', timestamp: daysAgo(40)},
        {goblin: 'a', type: 'persist', commitId: 'c4', timestamp: daysAgo(20)},
        {goblin: 'a', type: 'update', commitId: null, timestamp: daysAgo(19)},
        {goblin: 'a', type: 'persist', commitId: 'c5', timestamp: daysAgo(10)},
        {goblin: 'a', type: 'persist', commitId: 'c6', timestamp: daysAgo(1)},
      ]);
    }

    const rowids = (db) =>
      db
        .prepare(`SELECT rowid FROM actions ORDER BY rowid`)
        .all()
        .map((r) => r.rowid);

    it('keeps only 1 persist older than N days (max is not reached)', function () {
      const db = createDB();
      seed(db);
      const sweeper = new SoulSweeper(db, 'test');

      expect(sweeper.sweepForDays(30, 10, false)).to.equal(3);
      /* c1, its update and c2 are gone; c3 (the latest older one) is kept
       * together with the update that leads to it */
      expect(rowids(db)).to.deep.equal([4, 5, 6, 7, 8, 9]);
    });

    it('max is a ceiling that wins over the N days window', function () {
      const db = createDB();
      seed(db);
      const sweeper = new SoulSweeper(db, 'test');

      /* c4 is only 20 days old but it is the 3rd latest persist → removed */
      expect(sweeper.sweepForDays(30, 2, false)).to.equal(7);
      expect(rowids(db)).to.deep.equal([8, 9]);
    });
  });

  it('excluded goblins are never swept', function () {
    const db = createDB();
    insert(db, [
      {goblin: 'a', type: 'persist', commitId: 'c1', timestamp: '2025-01-01'},
      {goblin: 'a', type: 'persist', commitId: 'c2', timestamp: '2025-01-02'},
      {goblin: 'a', type: 'persist', commitId: 'c3', timestamp: '2025-01-03'},
      {goblin: chkp, type: 'update', commitId: null, timestamp: '2025-01-01'},
      {goblin: chkp, type: 'persist', commitId: 'c4', timestamp: '2025-01-02'},
      {goblin: chkp, type: 'persist', commitId: 'c5', timestamp: '2025-01-03'},
      {goblin: chkp, type: 'persist', commitId: 'c6', timestamp: '2025-01-04'},
    ]);

    const sweeper = new SoulSweeper(db, 'test', true);

    /* dry-run: only goblin 'a' is counted (1 row) */
    expect(sweeper.sweepByCount(2, true)).to.equal(1);
    expect(sweeper.sweepByCount(2, false)).to.equal(1);
    expect(sweeper.sweepByDatetime('2030-01-01', false)).to.equal(1);

    const count = (g) =>
      db.prepare(`SELECT COUNT(*) AS n FROM actions WHERE goblin = ?`).get(g).n;
    expect(count(chkp)).to.equal(4); /* intact */
    expect(count('a')).to.equal(1);
  });

  describe('sweepCheckpoints', function () {
    const makeSweeper = (db) => new SoulSweeper(db, 'test');

    const rowids = (db, goblin) =>
      db
        .prepare(`SELECT rowid FROM actions WHERE goblin = ? ORDER BY rowid`)
        .all(goblin)
        .map((r) => r.rowid);

    it('keeps the N latest persists even if updates are more recent', function () {
      const db = createDB();
      /* prettier-ignore */
      insert(db, [
        {goblin: chkp, type: 'persist', commitId: 'c1', timestamp: '2025-01-01'},
        {goblin: chkp, type: 'update', commitId: 'u1', timestamp: '2025-01-02'},
        {goblin: chkp, type: 'persist', commitId: 'c2', timestamp: '2025-01-02'},
        {goblin: chkp, type: 'persist', commitId: 'c3', timestamp: '2025-01-03'},
        {goblin: chkp, type: 'update', commitId: null, timestamp: '2025-01-04'},
        {goblin: chkp, type: 'update', commitId: null, timestamp: '2025-01-05'},
        {goblin: 'other', type: 'update', commitId: null, timestamp: '2025-01-01'},
      ]);

      /* c1 (beyond the 2 latest persists) + u1 + 2 trailing updates = 4 rows */
      expect(makeSweeper(db).sweepCheckpoints(2, false)).to.equal(4);
      expect(rowids(db, chkp)).to.deep.equal([3, 4]); /* c2, c3 */
      expect(rowids(db, 'other')).to.deep.equal([7]); /* untouched */
    });

    it('removes only non-persist actions when persists <= limit', function () {
      const db = createDB();
      /* prettier-ignore */
      insert(db, [
        {goblin: chkp, type: 'persist', commitId: 'c1', timestamp: '2025-01-01'},
        {goblin: chkp, type: 'update', commitId: null, timestamp: '2025-01-02'},
        {goblin: chkp, type: 'persist', commitId: 'c2', timestamp: '2025-01-03'},
      ]);

      expect(makeSweeper(db).sweepCheckpoints(5, false)).to.equal(1);
      expect(rowids(db, chkp)).to.deep.equal([1, 3]);
    });

    it('dry-run counts but deletes nothing', function () {
      const db = createDB();
      /* prettier-ignore */
      insert(db, [
        {goblin: chkp, type: 'persist', commitId: 'c1', timestamp: '2025-01-01'},
        {goblin: chkp, type: 'persist', commitId: 'c2', timestamp: '2025-01-02'},
        {goblin: chkp, type: 'update', commitId: null, timestamp: '2025-01-03'},
      ]);

      expect(makeSweeper(db).sweepCheckpoints(1, true)).to.equal(2);
      expect(rowids(db, chkp)).to.have.lengthOf(3);
    });

    it('returns 0 on an empty table and is idempotent', function () {
      const db = createDB();
      const sweeper = makeSweeper(db);
      expect(sweeper.sweepCheckpoints(3, false)).to.equal(0);

      /* prettier-ignore */
      insert(db, [
        {goblin: chkp, type: 'persist', commitId: 'c1', timestamp: '2025-01-01'},
        {goblin: chkp, type: 'update', commitId: null, timestamp: '2025-01-02'},
      ]);
      expect(sweeper.sweepCheckpoints(3, false)).to.equal(1);
      expect(sweeper.sweepCheckpoints(3, false)).to.equal(0);
    });

    it('throws for an invalid limit (and deletes nothing)', function () {
      const db = createDB();
      /* prettier-ignore */
      insert(db, [
        {goblin: chkp, type: 'persist', commitId: 'c1', timestamp: '2025-01-01'},
      ]);
      const sweeper = makeSweeper(db);

      for (const bad of [0, -1, 2.5, NaN, undefined]) {
        expect(() => sweeper.sweepCheckpoints(bad, false)).to.throw();
      }
      expect(rowids(db, chkp)).to.have.lengthOf(1);
    });
  });
});
