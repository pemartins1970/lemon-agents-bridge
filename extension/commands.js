import { CmdError } from './shared.js';
import { tabHandlers } from './tabs.js';
import { pageHandlers } from './page-commands.js';

const handlers = { ...tabHandlers, ...pageHandlers };

export async function handleCommand(id, cmd, args) {
  void id;
  if (typeof cmd !== 'string' || !Object.prototype.hasOwnProperty.call(handlers, cmd)) {
    throw new CmdError(`Unknown command: ${cmd}`, 'UNKNOWN_COMMAND');
  }
  // Handlers validate their own fields; anything that is not an object becomes an empty one.
  return handlers[cmd](args && typeof args === 'object' ? args : {});
}
