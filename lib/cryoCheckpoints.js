// @ts-check
const {Elf} = require('xcraft-core-goblin');
const {toCheckpointName} = require('./cryoCheckpoint.js');
const Goblin = require('xcraft-core-goblin');

class CryoCheckpoints extends Elf.Alone {
  async checkpoints$tool() {
    /* FIXME: must be moved on the server side */
    if (this.user.rank !== 'admin') {
      throw new Error('Forbidden');
    }

    const dbs = Goblin.getAllRipleyDB();
    for (const db of dbs) {
      const checkpoint = toCheckpointName(db);
      const id = `${checkpoint}@main`;
      const feedId = await this.newQuestFeed();

      try {
        const cryoCheckpoint = await this.quest.create(id, {
          _xcraftRPC: true,
          id,
          desktopId: feedId,
        });
        await cryoCheckpoint.upsert({_xcraftRPC: true});
      } catch {
        this.log.warn(`skip ${db} because the elf is not loaded`);
      }
    }

    return 'done';
  }

  async $tool(tool) {
    if (tool === 'checkpoints') {
      return {};
    }
    return {};
  }
}

module.exports = {CryoCheckpoints};
