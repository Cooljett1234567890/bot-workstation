// Driver registry. Adding a bot type = drop a module here and add one line.
// Each module: { meta, create(ctx) } — see driver.mjs for the contract.
import * as apiPi from "./api-pi.mjs";
import * as hermes from "./hermes.mjs";
import * as cliAcp from "./cli-acp.mjs";
import * as codex from "./codex.mjs";
import * as claude from "./claude.mjs";
import * as deepai from "./deepai.mjs";
import * as capy from "./capy.mjs";
import * as freebuff from "./freebuff.mjs";
import * as freeai from "./freeai.mjs";
import * as t3Adapter from "./t3-adapter.mjs";
import * as web from "./web.mjs";

export const DRIVERS = {
  "api-pi": apiPi,
  hermes: hermes,
  "cli-acp": cliAcp,
  codex: codex,
  "claude-code": claude,
  deepai: deepai,
  capy: capy,
  freebuff: freebuff,
  freeai: freeai,
  "t3-adapter": t3Adapter,
  web: web,
};

export function driverFor(type) {
  const d = DRIVERS[type];
  if (!d) throw new Error(`unknown bot type: ${type}`);
  return d;
}

export function driverCatalog() {
  return Object.entries(DRIVERS).map(([id, d]) => ({ id, ...d.meta }));
}
