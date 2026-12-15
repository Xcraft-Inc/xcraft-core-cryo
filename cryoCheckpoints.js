const {Elf} = require('xcraft-core-goblin');
const {CryoCheckpoints} = require('./lib/cryoCheckpoints.js');

exports.xcraftCommands = Elf.birth(CryoCheckpoints);
