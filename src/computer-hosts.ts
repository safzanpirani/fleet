// The computer tool on fleet's machines: finds the machine, takes turns on it, shrinks pictures.

import { hostname } from "node:os";
import { Computer, computerSchema, type ComputerRequest, type Hand } from "./computer.ts";
import { assertFeature, featureEnabled, resolveHosts, type FleetConfig, type Host } from "./config.ts";
import { routeSelector } from "./core.ts";
import { cuWinCall } from "./cu-daemon.ts";
import { machandCall } from "./machand.ts";

/** Longest side of a picture an agent gets. */
const PICTURE = 1280;

const hasHand = (h: Host) => h.os === "mac" || h.cuBackend === "winhand";

/** What drives `host` for the computer tool. */
function handOf(cfg: FleetConfig, host: Host): Hand {
  if (host.os === "mac") return { os: "mac", call: machandCall(host) };
  if (host.cuBackend !== "winhand") throw new Error(`${host.name} has no computer tool: it needs a Mac with machand or a Windows PC with winhand.`);
  return { os: "windows", call: async (op, opts) => {
    const r = await cuWinCall(cfg, host.name, JSON.stringify(op), opts);
    return { ok: !!r.reply?.ok, result: r.reply?.result as Record<string, unknown> | undefined, body: r.body,
      error: r.reply ? (r.reply.error as { code?: string; message?: string } | undefined) : { message: r.result.stderr.trim() || "no reply from winhand" } };
  } };
}

export interface Shown { text: string; failed: boolean; jpeg?: Uint8Array }

/** Runs computer requests on this Mac and on the machines `config` names. It remembers each
 *  machine's windows between calls. */
export function computerService(config: () => Promise<FleetConfig>): (req: ComputerRequest & { host?: string }) => Promise<Shown> {
  const computers = new Map<string, Computer>();
  // One call at a time per machine: two agents acting in one window would read each other's changes.
  const turns = new Map<string, Promise<unknown>>();

  async function find(named: string | undefined, picture: boolean): Promise<Hand & { name: string; autoPicture: boolean }> {
    // This Mac needs no fleet config.
    const here = hostname().split(".")[0]!.toLowerCase();
    if (process.platform === "darwin" && (named === undefined || named.toLowerCase() === here)) return { name: here, os: "mac", call: machandCall({ name: here }), autoPicture: true };
    const cfg = await config();
    const all = Object.entries(cfg.hosts).map(([name, h]) => ({ ...h, name }) as Host).filter(hasHand);
    if (!named) throw new Error(`Name the host. Machines with this tool: ${all.map((h) => h.name).join(", ")}.`);
    const [host, ...more] = resolveHosts(cfg, await routeSelector(cfg, named));
    if (!host || more.length || host.android) throw new Error("Name one Mac or Windows PC as host.");
    assertFeature([host], "cu", cfg);
    if (picture) assertFeature([host], "shot", cfg);
    return { name: host.name, ...handOf(cfg, host), autoPicture: featureEnabled(host, "shot", cfg) };
  }

  return async (params) => {
    try {
      const { host: named, ...request } = computerSchema.parse(params);
      const host = await find(named, !!request.picture);
      let computer = computers.get(host.name);
      if (!computer) computers.set(host.name, (computer = new Computer(host)));
      const turn = (turns.get(host.name) ?? Promise.resolve()).then(async () => {
        const { text, failed, image, picture } = await computer.run(request, host.autoPicture);
        if (!image) return { text, failed };
        const jpeg = await new Bun.Image(image).resize(PICTURE, PICTURE, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).bytes();
        const { width, height } = await new Bun.Image(jpeg).metadata();
        if (picture) computer.shown(picture.hwnd, picture.frame, width, height);
        return { text, failed, jpeg };
      });
      turns.set(host.name, turn.then(() => undefined, () => undefined));
      return await turn;
    } catch (error) {
      return { text: error instanceof Error ? error.message : String(error), failed: true };
    }
  };
}
