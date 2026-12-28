import { describe, expect, it } from "vitest";
import { defaultClaudeProjectsDir } from "../../src/core/claude/paths";
import { deriveUserDataDir, resolveExtensionPaths } from "../../src/extension/paths";

describe("extension paths", () => {
  const globalStorageFsPath =
    "/home/u/.vscode-server/data/User/globalStorage/claude2copilot.claude2copilot-session-bridge";

  it("derives the VS Code User data dir from globalStorage", () => {
    expect(deriveUserDataDir(globalStorageFsPath)).toBe("/home/u/.vscode-server/data/User");
  });

  it("resolves default paths", () => {
    const paths = resolveExtensionPaths({ globalStorageFsPath, homeDir: "/home/u" });
    expect(paths.claudeProjectsDir).toBe(defaultClaudeProjectsDir("/home/u"));
    expect(paths.copilotUserDataDir).toBe("/home/u/.vscode-server/data/User");
    expect(paths.manifestPath).toBe(
      "/home/u/.vscode-server/data/User/globalStorage/claude2copilot.claude2copilot-session-bridge/state/manifest.json",
    );
    expect(paths.backupsDir.endsWith("/backups")).toBe(true);
    expect(paths.reportsDir.endsWith("/reports")).toBe(true);
  });

  it("honors overrides", () => {
    const paths = resolveExtensionPaths({
      globalStorageFsPath,
      homeDir: "/home/u",
      claudeProjectsDir: "/custom/claude",
      copilotUserDataDir: "/custom/User",
    });
    expect(paths.claudeProjectsDir).toBe("/custom/claude");
    expect(paths.copilotUserDataDir).toBe("/custom/User");
  });
});
