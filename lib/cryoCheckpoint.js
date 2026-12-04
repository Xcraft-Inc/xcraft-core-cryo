// @ts-check
const {Elf} = require('xcraft-core-goblin');
const {string, number} = require('xcraft-core-stones');

class CryoCheckpointShape {
  id = string;
  generation = number;
}

class CryoCheckpointState extends Elf.Sculpt(CryoCheckpointShape) {}

function createCheckpoint(db) {
  const {jsify} = require('xcraft-core-utils/lib/string.js');
  const className =
    db.charAt(0).toUpperCase() + jsify(db.slice(1)).replace(/[^a-zA-Z]/g, '');

  const CryoCheckpointLogic = class extends Elf.Archetype {
    static db = db;
    state = new CryoCheckpointState();

    create(id) {
      const {state} = this;
      state.id = id;
      state.generation = 0;
    }

    upsert() {
      const {state} = this;
      ++state.generation;
    }
  };

  Object.defineProperty(CryoCheckpointLogic, 'name', {
    value: `${className}CryoCheckpointLogic`,
  });

  const CryoCheckpoint = class extends Elf {
    logic = Elf.getLogic(CryoCheckpointLogic);
    state = new CryoCheckpointState();

    async create(id, desktopId) {
      this.logic.create(id);
      await this.persist();
      return this;
    }

    async upsert() {
      this.logic.upsert();
      await this.persist();
    }

    delete() {}
  };

  Object.defineProperty(CryoCheckpoint, 'name', {
    value: `${className}CryoCheckpoint`,
  });

  return {CryoCheckpoint, CryoCheckpointLogic};
}

exports.xcraftCommands = (db) => {
  const {CryoCheckpoint, CryoCheckpointLogic} = createCheckpoint(db);
  return Elf.birth(CryoCheckpoint, CryoCheckpointLogic)();
};

/* const xBus = require('xcraft-core-bus');
 * await xBus.loadModule(this.quest.resp, ['cryoCheckpoint.js'], __dirname, {}, db);
 */
