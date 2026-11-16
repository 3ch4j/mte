import { resolveIn, str, type Tool } from "./guard.ts";

export const read: Tool = {
  name: "read",
  description: "Read a text file inside the working directory and return its contents exactly as stored.",
  parameters: { type: "object", properties: { path: { type: "string", description: "File path, relative to the working directory" } }, required: ["path"] },
  async run(args, { cwd }) {
    return Bun.file(resolveIn(cwd, str(args, "path"))).text();
  },
};
