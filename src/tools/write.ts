import { PrivacySafeError } from "../privacy.ts";
import {
  assertNotDeviceNode,
  exactRealPath,
  foldPath,
  isInside,
  realTarget,
  realTargetIn,
  replaceFile,
  str,
  type Tool,
} from "./guard.ts";

export const write: Tool<string> = {
  name: "write",
  description: "Create or fully overwrite a file inside the working directory. Missing parent directories are created.",
  dangerous: true,
  alwaysable: false, // a link can make two writes with the same path land in different places: every write is asked
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the working directory" },
      content: { type: "string", description: "Complete new file content" },
    },
    required: ["path", "content"],
  },
  async run(args, { cwd, protectedPaths, allowedWritePaths, privacy }) {
    const rawPath = str(args, "path");
    const content = str(args, "content");

    let path = rawPath;
    if (privacy) {
      const aliasInput = privacy.isAlias(rawPath);
      const classification = aliasInput ? "restricted" : privacy.classifyPath(rawPath, cwd);
      if (classification === "unknown") {
        throw new PrivacySafeError(
          "PRIVACY_CLASSIFICATION_UNKNOWN",
          "path classification is unknown; refusing to write",
        );
      }
      if (classification === "restricted" || aliasInput) {
        privacy.freezePersistenceBeforeRestricted();
        const res = privacy.resolveLocalAlias(rawPath, { cwd, requireProcessingGrant: true });
        if (!res.ok) throw new PrivacySafeError(res.code, res.message);
        if (!privacy.grants().processing || !privacy.canPersist("workspace_write")) {
          throw new PrivacySafeError(
            "PRIVACY_PERSISTENCE_DENIED",
            "restricted workspace writes require local processing and persistence grants",
          );
        }
        path = res.realPath;
      } else if (privacy.isTainted() && !privacy.canPersist("workspace_write")) {
        throw new PrivacySafeError(
          "PRIVACY_PERSISTENCE_DENIED",
          "workspace writes are blocked while restricted persistence is not granted",
        );
      }
    }

    const real = realTargetIn(cwd, path, protectedPaths, { allowedPaths: allowedWritePaths });
    await assertNotDeviceNode(real, path);
    const isPrivate =
      !isInside(realTarget(cwd), real) ||
      (allowedWritePaths ?? []).some((a) => foldPath(exactRealPath(a)) === foldPath(real));
    const n = await replaceFile(real, content, isPrivate ? { private: true } : undefined); // temp file + rename; creates parent dirs
    return `wrote ${n} bytes to ${path}`;
  },
};
