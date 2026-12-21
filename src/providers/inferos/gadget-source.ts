// Modified by InferLab for the inferAgent local fork, 2026-11-29.
export const inferAgentGadgetSource = `import { DurableObject } from 'cloudflare:workers';
export class Gadget extends DurableObject {
  #connection(name) {
    if (name === 'inferlab') return this.env.INFERLAB;
    if (name === 'infercrm') return this.env.INFERCRM;
    throw new Error('Connection is not granted to inferAgent.');
  }
  listTools(connection) { return this.#connection(connection).listTools(); }
  callTool(connection, name, input, origin) {
    const target = this.#connection(connection);
    return connection === 'infercrm' && origin ? target.callTool(name, input, origin) : target.callTool(name, input);
  }
  getActionResult(connection, id) { return this.#connection(connection).getActionResult(id); }
}`;
