import { resolveIn, type Tool } from "./index.ts";

export const write: Tool = {
  name: "write",
  description: "Create or fully overwrite a file inside the working directory. Missing parent directories are created.",
  dangerous: true,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the working directory" },
      content: { type: "string", description: "Complete new file content" },
    },
    required: ["path", "content"],
  },
  async run({ path, content }, { cwd }) {
    const n = await Bun.write(resolveIn(cwd, path), content); // creates parent dirs
    return `wrote ${n} bytes to ${path}`;
  },
};
