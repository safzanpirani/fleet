// omp's `computer` tool: the same tool as in `fleet mcp cu`, shown to the model with its pictures.
// Load it with a one-line file in ~/.omp/agent/extensions:
//   export { default } from "/path/to/fleet/omp/computer.ts";

import { ACTIONS, COMPUTER_DESCRIPTION, type ComputerRequest } from "../src/computer.ts";
import { computerService } from "../src/computer-hosts.ts";
import { loadConfig } from "../src/config.ts";

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
interface Omp {
  // omp's own zod: a schema from another copy is not recognized.
  zod: typeof import("zod").z;
  registerTool(tool: Record<string, unknown>): void;
  on(event: "session_shutdown", handler: () => Promise<void>): void;
}

export default function computer(omp: Omp) {
  const z = omp.zod;
  const run = computerService(loadConfig);
  omp.on("session_shutdown", () => run.end());
  omp.registerTool({
    name: "computer",
    label: "Computer",
    loadMode: "essential",
    approval: "exec",
    description: COMPUTER_DESCRIPTION,
    parameters: z.object({
      host: z.string().optional().describe("Which machine. Leave out for the machine this runs on."),
      app: z.union([z.number(), z.string()]).optional().describe("App name, window title, or window number. Leave out to list what is open."),
      actions: z.array(z.object({
        do: z.enum(ACTIONS),
        on: z.union([z.number(), z.string(), z.array(z.number())]).optional().describe("The control: its number, its exact name, or [x,y] in the last picture."),
        app: z.union([z.number(), z.string()]).optional().describe("Go on in this window."),
        text: z.string().optional(),
        enter: z.boolean().optional(),
        gone: z.boolean().optional(),
        seconds: z.number().optional(),
        direction: z.enum(["up", "down", "left", "right"]).optional(),
        amount: z.number().optional(),
      })).optional().describe("Steps to do in order. Stops at the first one that fails."),
      find: z.union([z.number(), z.string()]).optional().describe("Show only the controls that contain this text, or what a number holds."),
      picture: z.boolean().optional().describe("Also return a picture of the window."),
    }),
    async execute(_id: string, params: ComputerRequest & { host?: string }) {
      const { text, failed, jpeg } = await run(params);
      const content: Content[] = [{ type: "text", text }];
      if (jpeg) content.push({ type: "image", data: Buffer.from(jpeg).toString("base64"), mimeType: "image/jpeg" });
      return { content, isError: failed };
    },
  });
}
