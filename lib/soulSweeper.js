'use strict';

const {hrtime} = require('node:process');
const xLog = require('xcraft-core-log')('sweeper');

class SoulSweeper {
  #name;
  #sqlite;
  #checkpoint;

  #analyzeLimit;
  #analyzeLimitSQL = `
    PRAGMA analysis_limit = 1000;
  `;
  #analyze;
  #analyzeSQL = `
    ANALYZE;
  `;

  #vacuum;
  #vacuumSQL = `
    VACUUM;
  `;

  #sweepByDatetime;
  #sweepByDatetimeDryrun;
  #sweepByDatetimeBaseSQL = `
    WITH ranked AS (
      SELECT rowid, goblin,
             ROW_NUMBER() OVER (
               PARTITION BY goblin ORDER BY rowid DESC
             ) AS row_number
      FROM actions
      WHERE type = 'persist'
        AND commitId IS NOT NULL
        AND goblin != $checkpoint
        AND timestamp < $datetime -- PARAMETER
    ),
    thresholds AS (
      SELECT goblin, MAX(rowid) AS max_rowid
      FROM (
        SELECT goblin, rowid
        FROM ranked
        WHERE row_number = 2  -- 2nd latest persist before datetime: last one removed (the latest one is kept)
      )
      GROUP BY goblin
    )
    SELECT actions.rowid
    FROM actions
    INNER JOIN thresholds ON actions.goblin = thresholds.goblin
    WHERE actions.rowid <= thresholds.max_rowid
  `;
  #sweepByDatetimeSQL = `
    DELETE FROM actions
    WHERE rowid IN (
      ${this.#sweepByDatetimeBaseSQL}
    )
  `;
  #sweepByDatetimeDryrunSQL = `
    SELECT count(*) AS changes
    FROM (
      ${this.#sweepByDatetimeBaseSQL}
    )
  `;

  #sweepByCount;
  #sweepByCountDryrun;
  #sweepByCountBaseSQL = `
    WITH ranked AS (
      SELECT rowid, goblin,
             ROW_NUMBER() OVER (
               PARTITION BY goblin ORDER BY rowid DESC
             ) AS row_number
      FROM actions
      WHERE type = 'persist'
        AND commitId IS NOT NULL
        AND goblin != $checkpoint
    ),
    thresholds AS (
      SELECT goblin, rowid
      FROM ranked
      WHERE row_number = $count  -- X-th latest persist: kept (rowid < threshold)
    )
    SELECT actions.rowid
    FROM actions
    INNER JOIN thresholds ON actions.goblin = thresholds.goblin
    WHERE actions.rowid < thresholds.rowid
  `;
  #sweepByCountSQL = `
    DELETE FROM actions
    WHERE rowid IN (
      ${this.#sweepByCountBaseSQL}
    )
  `;
  #sweepByCountDryrunSQL = `
    SELECT count(*) AS changes
    FROM (
      ${this.#sweepByCountBaseSQL}
    )
  `;

  #sweepCheckpoints;
  #sweepCheckpointsDryrun;
  #sweepCheckpointsDryrunSQL = `
    SELECT count(*) AS changes
    FROM actions
    WHERE goblin = $checkpoint
      AND (
        type != 'persist'
        OR rowid IN (
          SELECT rowid
          FROM actions
          WHERE goblin = $checkpoint
            AND type = 'persist'
            AND commitId IS NOT NULL
          ORDER BY rowid DESC
          LIMIT -1 OFFSET $limit
        )
      )
  `;
  #sweepCheckpointsSQL = `
    DELETE FROM actions
    WHERE goblin = $checkpoint
      AND (
        type != 'persist'
        OR rowid IN (
          SELECT rowid
          FROM actions
          WHERE goblin = $checkpoint
            AND type = 'persist'
            AND commitId IS NOT NULL
          ORDER BY rowid DESC
          LIMIT -1 OFFSET $limit
        )
      )
  `;

  constructor(sqlite, name, withCommits = true) {
    const {toCheckpointName} = require('./cryoCheckpoint.js');

    this.#name = name;
    this.#sqlite = sqlite;

    this.#analyzeLimit = this.#sqlite.prepare(this.#analyzeLimitSQL);
    this.#analyze = this.#sqlite.prepare(this.#analyzeSQL);
    this.#vacuum = this.#sqlite.prepare(this.#vacuumSQL);

    const checkpoint = toCheckpointName(name);
    this.#checkpoint = `${checkpoint}-${checkpoint}@main`;

    const patch = (query) =>
      withCommits ? query : query.replaceAll('AND commitId IS NOT NULL', '');

    this.#sweepByCount = this.#sqlite.prepare(
      patch(this.#sweepByCountSQL) //
    );
    this.#sweepByCountDryrun = this.#sqlite.prepare(
      patch(this.#sweepByCountDryrunSQL)
    );

    this.#sweepByDatetime = this.#sqlite.prepare(
      patch(this.#sweepByDatetimeSQL)
    );
    this.#sweepByDatetimeDryrun = this.#sqlite.prepare(
      patch(this.#sweepByDatetimeDryrunSQL)
    );

    this.#sweepCheckpoints = this.#sqlite.prepare(this.#sweepCheckpointsSQL);
    this.#sweepCheckpointsDryrun = this.#sqlite.prepare(
      this.#sweepCheckpointsDryrunSQL
    );
  }

  #time(time) {
    return Number(hrtime.bigint() / 1_000_000n - time / 1_000_000n) / 1000;
  }

  #log(dryrun, ...args) {
    xLog.dbg(`[${this.#name}${dryrun ? ':dryrun' : ''}]`, ...args);
  }

  #before(dryrun) {
    if (dryrun) {
      return;
    }

    this.#analyzeLimit.run();
    this.#analyze.run();
  }

  #after(dryrun, changes) {
    if (dryrun || !(changes >= 100_000)) {
      return;
    }

    const time = hrtime.bigint();
    try {
      this.#log(false, `begin VACUUM after ${changes} changes`);
      this.#vacuum.run();
    } finally {
      this.#log(false, `end VACUUM after ${this.#time(time)}s`);
    }
  }

  /**
   * Run the sweeper to keep 'count' persist actions (slow)
   *
   * It keeps all intermediate actions between the persist actions.
   * All other actions are deleted and the database is shrunk.
   *
   * @param {number} [count] between >=1 and <=100 (default 4)
   * @param {boolean} [dryrun] if true, reports and nothing is deleted
   * @returns {number} the number of deleted rows
   */
  sweepByCount(count = 4, dryrun = true) {
    if (count > 100 || count < 1) {
      throw new Error(`'count' must be between 1 and 100`);
    }

    let changes;

    this.#log(dryrun, `begin sweepByCount count=${count}`);

    const time = hrtime.bigint();
    try {
      this.#before(dryrun);

      if (dryrun) {
        ({changes} = this.#sweepByCountDryrun.get({
          count,
          checkpoint: this.#checkpoint,
        }));
        this.#log(
          dryrun,
          `→ ${changes} can be swept out in order to keep ${count} persists by id`
        );
        return changes;
      }

      ({changes} = this.#sweepByCount.run({
        count,
        checkpoint: this.#checkpoint,
      }));
      this.#log(dryrun, `→ ${changes} are swept out`);
      return changes;
    } finally {
      this.#log(dryrun, `end sweepByCount after ${this.#time(time)}s`);
      this.#after(dryrun, changes);
    }
  }

  /**
   * Run the sweeper to keep persist actions from 'datetime' (slow)
   *
   * It keeps all intermediate actions between the persist actions.
   * All other actions are deleted and the database is shrunk.
   *
   * @param {string} [datetime] Date ISO String (default now)
   * @param {boolean} [dryrun] if true, reports and nothing is deleted
   * @returns {number} the number of deleted rows
   */
  sweepByDatetime(datetime = this.#sqlite.timestamp(), dryrun = true) {
    let changes;

    this.#log(dryrun, `begin sweepByDatetime datetime=${datetime}`);

    const time = hrtime.bigint();
    try {
      this.#before(dryrun);

      if (dryrun) {
        ({changes} = this.#sweepByDatetimeDryrun.get({
          datetime,
          checkpoint: this.#checkpoint,
        }));
        this.#log(dryrun, `→ ${changes} can be swept out`);
        return changes;
      }

      ({changes} = this.#sweepByDatetime.run({
        datetime,
        checkpoint: this.#checkpoint,
      }));
      this.#log(dryrun, `→ ${changes} are swept out`);
      return changes;
    } finally {
      this.#log(dryrun, `end sweepByDatetime after ${this.#time(time)}s`);
      this.#after(dryrun, changes);
    }
  }

  /**
   * Run the sweeper for N days strategy
   *
   * It keeps at most MAX persists by goblin, and among them only one
   * persist older than N days (all the others kept are newer).
   * The intermediate actions following a kept persist are kept as well.
   *
   * @param {number} [days] number of days
   * @param {number} [max] max persists
   * @param {boolean} [dryrun] if true, reports and nothing is deleted
   * @returns {number} number of swept actions
   */
  sweepForDays(days = 30, max = 10, dryrun = true) {
    const date = new Date();
    date.setDate(date.getDate() - days);
    const datetime = date.toISOString();

    let changes = 0;
    /* Keep max persists by goblin */
    changes += this.sweepByCount(max, dryrun);
    /* Keep only 1 persist older than `days` days */
    changes += this.sweepByDatetime(datetime, dryrun);
    return changes;
  }

  sweepCheckpoints(limit, dryrun = true) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`'limit' must be an integer >= 1`);
    }

    let changes;
    this.#log(dryrun, `begin sweepCheckpoints limit=${limit}`);

    const time = hrtime.bigint();
    try {
      const params = {limit, checkpoint: this.#checkpoint};
      if (dryrun) {
        ({changes} = this.#sweepCheckpointsDryrun.get(params));
        this.#log(dryrun, `→ ${changes} can be swept out`);
        return changes;
      }
      ({changes} = this.#sweepCheckpoints.run(params));
      this.#log(dryrun, `→ ${changes} are swept out`);
      return changes;
    } finally {
      this.#log(dryrun, `end sweepCheckpoints after ${this.#time(time)}s`);
      this.#after(dryrun, changes);
    }
  }
}

module.exports = SoulSweeper;
