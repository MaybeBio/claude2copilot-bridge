import { access, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as mockVscode from "../mocks/vscode";
import { registerBridgeParticipant, PARTICIPANT_ID } from "../../src/extension/chat/participant";
import type { ExtensionPaths } from "../../src/extension/paths";
import { parseClaudeTranscript } from "../../src/core/claude/reader";
import { buildHandoffPrompt } from "../../src/core/convert/handoff";
import type { CanonicalSession } from "../../src/core/model";

const fixture = path.join(__dirname, "..", "fixtures", "claude-basic.jsonl");
const temps: string[] = [];

beforeEach(() => {
  mockVscode.quickPickQueue.length = 0;
  mockVscode.executedCommands.length = 0;
});

afterEach(async () => {
  while (temps.length) await rm(temps.pop()!, { recursive: true, force: true });
});

async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), "c2c-participant-"));
  temps.push(root);
  const projectsDir = path.join(root, "claude", "projects");
  const projectDir = path.join(projectsDir, "-data2-demo");
  await mkdir(projectDir, { recursive: true });
  await cp(fixture, path.join(projectDir, "sess-1.jsonl"));
  const storageDir = path.join(root, "storage");
  const paths: ExtensionPaths = {
    claudeProjectsDir: projectsDir,
    copilotUserDataDir: path.join(root, "User"),
    extensionStorageDir: storageDir,
    manifestPath: path.join(storageDir, "state", "manifest.json"),
    backupsDir: path.join(storageDir, "backups"),
    reportsDir: path.join(storageDir, "reports"),
  };
  const state = new Map<string, unknown>();
  const context = {
    subscriptions: [] as Array<{ dispose: () => void }>,
    globalState: {
      get: (key: string) => state.get(key),
      update: async (key: string, value: unknown) => {
        state.set(key, value);
      },
    },
  };
  registerBridgeParticipant(context as any, {
    getPaths: () => paths,
    getConfig: () => ({
      claudeProjectsDir: "",
      copilotUserDataDir: "",
      contextMaxChars: 24000,
      contextTailEntries: 20,
      experimentalNativeWrite: false,
      backupBeforeWrite: true,
    }),
  });
  const participant = mockVscode.getLastParticipant();
  if (!participant) throw new Error("participant not registered");
  expect(participant.id).toBe(PARTICIPANT_ID);
  return { paths, handler: participant.handler };
}

function makeStream() {
  const markdownParts: string[] = [];
  const buttons: Array<{ command: string; title: string; arguments?: unknown[] }> = [];
  const progressParts: string[] = [];
  return {
    markdownParts,
    buttons,
    progressParts,
    stream: {
      markdown(value: string | { value: string }) {
        markdownParts.push(typeof value === "string" ? value : value.value);
      },
      button(command: { command: string; title: string; arguments?: unknown[] }) {
        buttons.push(command);
      },
      progress(value: string) {
        progressParts.push(value);
      },
    },
    text() {
      return markdownParts.join("");
    },
  };
}

function makeModel(chunks: string[] = ["Hello ", "from model"], fail?: Error) {
  const requests: Array<Array<{ role: string; content: string }>> = [];
  const model = {
    id: "gpt-test",
    name: "GPT Test",
    vendor: "copilot",
    family: "gpt",
    version: "1",
    maxInputTokens: 8000,
    requests,
    async sendRequest(messages: Array<{ role: string; content: string }>) {
      requests.push(messages);
      if (fail) throw fail;
      return {
        text: (async function* () {
          for (const c of chunks) yield c;
        })(),
      };
    },
  };
  return model;
}

const token = { isCancellationRequested: false };

describe("Bridge chat participant", () => {
  it("/open renders the resumable Claude history and a session marker", async () => {
    const { handler } = await setup();
    const out = makeStream();
    const model = makeModel();
    const result = await handler(
      { command: "open", prompt: "sess-1", model },
      { history: [] },
      out.stream,
      token,
    );
    expect(result).toEqual({ metadata: { sessionId: "sess-1" } });
    expect(out.text()).toContain("Resumed Claude Code session: Fix login");
    expect(out.text()).toContain("Fix login");
    expect(out.text()).toContain("<!-- claude2copilot:session=sess-1 -->");
  });

  it("continues a bound session: sends structured multi-turn messages and persists the reply", async () => {
    const { handler, paths } = await setup();
    const model = makeModel(["Answer: ", "done"]);
    const open = makeStream();
    await handler({ command: "open", prompt: "sess-1", model }, { history: [] }, open.stream, token);

    const history = [{ response: [{ value: { value: open.text() } }] }];
    const turn = makeStream();
    const result = await handler(
      { command: undefined, prompt: "What next?", model },
      { history },
      turn.stream,
      token,
    );
    expect(result).toEqual({ metadata: { sessionId: "sess-1" } });
    expect(turn.text()).toContain("context sent to GPT Test");
    expect(turn.text()).toContain("Answer: done");

    expect(model.requests).toHaveLength(1);
    const sent = model.requests[0];
    expect(sent[0].role).toBe("user");
    expect(sent[0].content).toContain("Fix login");
    expect(sent.some((m) => m.role === "assistant")).toBe(true);
    const last = sent[sent.length - 1];
    expect(last.role).toBe("user");
    expect(last.content.endsWith("What next?")).toBe(true);

    const saved = JSON.parse(
      await readFile(path.join(paths.extensionStorageDir, "continuations", "sess-1.json"), "utf8"),
    );
    expect(saved.entries.map((e: any) => [e.role, e.text])).toEqual([
      ["user", "What next?"],
      ["assistant", "Answer: done"],
    ]);
    expect(saved.model).toBe("GPT Test");
  });

  it("asks for a project then a session when no session is bound, then continues", async () => {
    const { handler } = await setup();
    mockVscode.quickPickQueue.push((items) => items[0]);
    mockVscode.quickPickQueue.push((items) => items[0]);
    const model = makeModel(["ok"]);
    const out = makeStream();
    const result = await handler(
      { command: undefined, prompt: "first question", model },
      { history: [] },
      out.stream,
      token,
    );
    expect(result).toEqual({ metadata: { sessionId: "sess-1" } });
    expect(out.text()).toContain("Continuing Claude Code session");
    expect(out.text()).toContain("ok");
    expect(model.requests[0][model.requests[0].length - 1].content.endsWith("first question")).toBe(true);
  });

  it("/list and /project render plain markdown lists (no buttons)", async () => {
    const { handler } = await setup();
    const model = makeModel();
    const listOut = makeStream();
    await handler({ command: "list", prompt: "", model }, { history: [] }, listOut.stream, token);
    expect(listOut.text()).toContain("/data2/demo");
    expect(listOut.text()).toContain("/resume");
    expect(listOut.buttons).toEqual([]);

    const projectOut = makeStream();
    await handler(
      { command: "project", prompt: "-data2-demo", model },
      { history: [] },
      projectOut.stream,
      token,
    );
    expect(projectOut.text()).toContain("Fix login");
    expect(projectOut.text()).toContain("sess-1");
    expect(projectOut.buttons).toEqual([]);
  });

  it("/history shows the bound session page and rejects unbound chats", async () => {
    const { handler } = await setup();
    const model = makeModel();
    const open = makeStream();
    await handler({ command: "open", prompt: "sess-1", model }, { history: [] }, open.stream, token);
    const history = [{ response: [{ value: { value: open.text() } }] }];
    const paged = makeStream();
    const result = await handler(
      { command: "history", prompt: "2", model },
      { history },
      paged.stream,
      token,
    );
    expect(result).toMatchObject({ metadata: { sessionId: "sess-1", page: 1 } });
    expect(paged.text()).toContain("Resumed Claude Code session: Fix login");

    const unbound = makeStream();
    await handler({ command: "history", prompt: "1", model }, { history: [] }, unbound.stream, token);
    expect(unbound.text()).toContain("No session is bound");
  });

  it("/context last N limits the context sent and shows an estimate", async () => {
    const { handler, paths } = await setup();
    const model = makeModel(["ok"]);
    const open = makeStream();
    await handler({ command: "open", prompt: "sess-1", model }, { history: [] }, open.stream, token);
    let history = [{ response: [{ value: { value: open.text() } }] }];

    const setOut = makeStream();
    await handler(
      { command: "context", prompt: "last 1", model },
      { history },
      setOut.stream,
      token,
    );
    expect(setOut.text()).toContain("last 1 turns");
    const saved = JSON.parse(
      await readFile(path.join(paths.extensionStorageDir, "continuations", "sess-1.json"), "utf8"),
    );
    expect(saved.tailTurns).toBe(1);

    const info = makeStream();
    await handler({ command: "context", prompt: "", model }, { history }, info.stream, token);
    expect(info.text()).toContain("opening task intent + last 1 turns");
    expect(info.text()).toContain("next request estimate");

    const turn = makeStream();
    await handler({ command: undefined, prompt: "new question", model }, { history }, turn.stream, token);
    expect(turn.text()).toContain("turns 2/4");
    const sent = model.requests[0];
    expect(sent[0].content).toContain("Fix login");
    expect(sent[sent.length - 1].content).toContain("new question");
    expect(sent.some((m) => m.content.includes("Also see"))).toBe(false);
  });

  it("/save writes the resumed history plus new turns to a new Claude session", async () => {
    const { handler, paths } = await setup();
    const model = makeModel(["Answer: done"]);
    const open = makeStream();
    await handler({ command: "open", prompt: "sess-1", model }, { history: [] }, open.stream, token);
    const history = [{ response: [{ value: { value: open.text() } }] }];
    const turn = makeStream();
    await handler({ command: undefined, prompt: "small task", model }, { history }, turn.stream, token);

    const saveOut = makeStream();
    const result = await handler({ command: "save", prompt: "", model }, { history }, saveOut.stream, token);
    expect(saveOut.text()).toContain("Saved to Claude Code");
    expect(result).toMatchObject({ metadata: { sessionId: "sess-1", savedSessionId: expect.any(String) } });
    const savedId = (result as any).metadata.savedSessionId as string;
    const file = path.join(paths.claudeProjectsDir, "-data2-demo", `${savedId}.jsonl`);
    await access(file);
    const { session } = await parseClaudeTranscript(file);
    expect(session.entries.some((e) => e.text === "Answer: done")).toBe(true);
    expect(session.entries.some((e) => e.text === "small task")).toBe(true);
    const manifest = JSON.parse(await readFile(paths.manifestPath, "utf8"));
    expect(manifest.imports[savedId]).toBeTruthy();

    const saveAgain = makeStream();
    const result2 = await handler({ command: "save", prompt: "", model }, { history }, saveAgain.stream, token);
    expect((result2 as any).metadata.savedSessionId).toBe(savedId);
    expect(saveAgain.text()).toContain("updated existing saved session");
    const files = (await readdir(path.join(paths.claudeProjectsDir, "-data2-demo"))).filter((f) => f.endsWith(".jsonl"));
    expect(files.sort()).toEqual([`${savedId}.jsonl`, "sess-1.jsonl"].sort());
    const savedSession = (await parseClaudeTranscript(file)).session;
    expect(savedSession.title).toBe("Fix login (Copilot)");

    const renameOut = makeStream();
    const renamed = await handler(
      { command: "save", prompt: "小任务修复",
      model: makeModel() },
      { history },
      renameOut.stream,
      token,
    );
    expect((renamed as any).metadata.savedSessionId).toBe(savedId);
    expect(renameOut.text()).toContain("session name: **小任务修复**");
    expect((await parseClaudeTranscript(file)).session.title).toBe("小任务修复");
  });

  it("/handoff prefills native Copilot Chat with selected turns and reports sizes", async () => {
    const { handler } = await setup();
    const model = makeModel();
    const open = makeStream();
    await handler({ command: "open", prompt: "sess-1", model }, { history: [] }, open.stream, token);
    const history = [{ response: [{ value: { value: open.text() } }] }];

    const out = makeStream();
    const result = await handler(
      { command: "handoff", prompt: "last 1", model },
      { history },
      out.stream,
      token,
    );
    expect(result).toMatchObject({ metadata: { sessionId: "sess-1", mode: "prefilled" } });
    expect(mockVscode.executedCommands).toContainEqual({
      command: "workbench.action.chat.open",
      args: [
        expect.objectContaining({
          query: expect.stringContaining("[claude2copilot handoff]"),
          isPartialQuery: true,
        }),
      ],
    });
    const call = mockVscode.executedCommands.find((c) => c.command === "workbench.action.chat.open")!;
    const query = (call.args[0] as { query: string }).query;
    expect(query).toContain("Fix login");
    expect(query).toContain("Thanks");
    expect(query).not.toContain("Also see");
    expect(out.text()).toContain("Handoff prompt for native Copilot Chat");
    expect(out.text()).toContain("prefilled in the native Copilot Chat input box");
    expect(out.text()).toContain("opening task intent + last 1 turns");
  });

  it("/file attaches a script so the next question can read it", async () => {
    const { handler } = await setup();
    const model = makeModel(["ok"]);
    const open = makeStream();
    await handler({ command: "open", prompt: "sess-1", model }, { history: [] }, open.stream, token);
    const history = [{ response: [{ value: { value: open.text() } }] }];

    const fileOut = makeStream();
    const result = await handler(
      { command: "file", prompt: "/data2/nonexistent/check.py", model },
      { history },
      fileOut.stream,
      token,
    );
    expect(fileOut.text()).toContain("Cannot read file");

    // create a real temp file and attach it
    const tmp = await mkdtemp(path.join(os.tmpdir(), "c2c-file-"));
    temps.push(tmp);
    const script = path.join(tmp, "score.py");
    await writeFile(script, "def main():\n    return 42\n");

    const attachOut = makeStream();
    await handler({ command: "file", prompt: script, model }, { history }, attachOut.stream, token);
    expect(attachOut.text()).toContain("Attached");

    const turn = makeStream();
    await handler({ command: undefined, prompt: "解释一下 score.py", model }, { history }, turn.stream, token);
    expect(turn.text()).toContain("attached files");
    const sent = model.requests[0];
    expect(sent[sent.length - 1].content).toContain("def main()");
    expect(sent[sent.length - 1].content).toContain("解释一下 score.py");

    const clearOut = makeStream();
    await handler({ command: "file", prompt: "clear", model }, { history }, clearOut.stream, token);
    expect(clearOut.text()).toContain("Cleared");
    const sentBefore = model.requests.length;
    await handler({ command: undefined, prompt: "again", model }, { history }, makeStream().stream, token);
    expect(model.requests[sentBefore][model.requests[sentBefore].length - 1].content).not.toContain("def main()");
  });

  it("merges the native Copilot Chat handoff conversation into /save", async () => {
    const { handler, paths } = await setup();
    const model = makeModel();
    const open = makeStream();
    await handler({ command: "open", prompt: "sess-1", model }, { history: [] }, open.stream, token);
    const history = [{ response: [{ value: { value: open.text() } }] }];

    // record a handoff on this session
    const ho = makeStream();
    await handler({ command: "handoff", prompt: "", model }, { history }, ho.stream, token);

    // create a native Copilot Chat transcript containing the handoff marker + a conversation
    const srcSession: CanonicalSession = {
      source: "claude",
      sourceSessionId: "sess-1",
      title: "Fix login",
      cwd: "/data2/demo",
      entries: [{ id: "e0", role: "user", kind: "text", text: "orig" }],
    };
    const { prompt } = buildHandoffPrompt(srcSession, { maxChars: 24000, tailEntries: 20 });
    const transcriptsDir = path.join(
      paths.copilotUserDataDir,
      "workspaceStorage",
      "wsNative",
      "GitHub.copilot-chat",
      "transcripts",
    );
    await mkdir(transcriptsDir, { recursive: true });
    const nativeLines = [
      { type: "session.start", data: { sessionId: "cs-native", startTime: "2026-12-23T01:00:00.000Z" }, id: "i0", timestamp: "2026-12-23T01:00:00.000Z", parentId: null },
      { type: "user.message", data: { content: prompt, attachments: [] }, id: "i1", timestamp: "2026-12-23T01:01:00.000Z", parentId: "i0" },
      { type: "assistant.message", data: { messageId: "m1", content: "native answer", toolRequests: [] }, id: "i2", timestamp: "2026-12-23T01:02:00.000Z", parentId: "i1" },
      { type: "user.message", data: { content: "follow up", attachments: [] }, id: "i3", timestamp: "2026-12-23T01:03:00.000Z", parentId: "i2" },
      { type: "assistant.message", data: { messageId: "m2", content: "second answer", toolRequests: [] }, id: "i4", timestamp: "2026-12-23T01:04:00.000Z", parentId: "i3" },
    ];
    await writeFile(
      path.join(transcriptsDir, "cs-native.jsonl"),
      nativeLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    );

    const saveOut = makeStream();
    const result = await handler(
      { command: "save", prompt: "bridge_test", model },
      { history },
      saveOut.stream,
      token,
    );
    const savedId = (result as any).metadata.savedSessionId as string;
    const file = path.join(paths.claudeProjectsDir, "-data2-demo", `${savedId}.jsonl`);
    const { session: savedSession } = await parseClaudeTranscript(file);
    const texts = savedSession.entries.map((e) => e.text);
    expect(texts).toContain("native answer");
    expect(texts).toContain("follow up");
    expect(texts).toContain("second answer");
    expect(saveOut.text()).toContain("handoff conversation:");
    expect(saveOut.text()).toContain("cs-native");
  });

  it("merges native handoff via session-store.db when the transcript lacks the handoff user message", async () => {
    const { handler, paths } = await setup();
    const model = makeModel();
    const open = makeStream();
    await handler({ command: "open", prompt: "sess-1", model }, { history: [] }, open.stream, token);
    const history = [{ response: [{ value: { value: open.text() } }] }];
    const ho = makeStream();
    await handler({ command: "handoff", prompt: "", model }, { history }, ho.stream, token);

    const srcSession: CanonicalSession = {
      source: "claude",
      sourceSessionId: "sess-1",
      title: "Fix login",
      cwd: "/data2/demo",
      entries: [{ id: "e0", role: "user", kind: "text", text: "orig" }],
    };
    const { prompt } = buildHandoffPrompt(srcSession, { maxChars: 24000, tailEntries: 20 });
    const handoffUserText = `${prompt}\n\n解释一下 score.py`;

    // transcript WITHOUT the handoff prompt user.message, but with the assistant reply and follow-ups
    const transcriptsDir = path.join(
      paths.copilotUserDataDir,
      "workspaceStorage",
      "wsNative2",
      "GitHub.copilot-chat",
      "transcripts",
    );
    await mkdir(transcriptsDir, { recursive: true });
    const reply = "要将 claude2copilot-session-bridge 发布到 VS Code Marketplace，按下面步骤操作即可：\n\n1. register publisher";
    const nativeLines = [
      { type: "session.start", data: { sessionId: "cs-dbonly", startTime: "2026-12-28T10:38:52.000Z" }, id: "i0", timestamp: "2026-12-28T10:38:52.000Z", parentId: null },
      { type: "assistant.message", data: { messageId: "m1", content: reply, toolRequests: [{ toolCallId: "call_1", name: "read_file", arguments: "{}", type: "function" }] }, id: "i1", timestamp: "2026-12-28T10:39:28.140Z", parentId: "i0" },
      { type: "tool.execution_start", data: { toolCallId: "call_1", toolName: "read_file", arguments: "{}" }, id: "i2", timestamp: "2026-12-28T10:39:28.200Z", parentId: "i1" },
      { type: "tool.execution_complete", data: { toolCallId: "call_1", success: true, result: { content: "file body" } }, id: "i3", timestamp: "2026-12-28T10:39:28.300Z", parentId: "i2" },
      { type: "user.message", data: { content: "现在就开始操作", attachments: [] }, id: "i4", timestamp: "2026-12-28T10:40:23.174Z", parentId: "i3" },
      { type: "assistant.message", data: { messageId: "m2", content: "Done with the steps.", toolRequests: [] }, id: "i5", timestamp: "2026-12-28T10:40:46.000Z", parentId: "i4" },
    ];
    await writeFile(
      path.join(transcriptsDir, "cs-dbonly.jsonl"),
      nativeLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    );

    // session-store.db with the handoff turn recorded (marker + assistant reply)
    const dbDir = path.join(paths.copilotUserDataDir, "globalStorage", "github.copilot-chat");
    await mkdir(dbDir, { recursive: true });
    const db = new DatabaseSync(path.join(dbDir, "session-store.db"));
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, summary TEXT, updated_at TEXT);
      CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, turn_index INTEGER, user_message TEXT, assistant_response TEXT, timestamp TEXT);
    `);
    db.prepare("INSERT INTO sessions (id, cwd, summary, updated_at) VALUES (?, ?, ?, ?)").run(
      "cs-dbonly",
      "/data2/demo",
      "现在就开始操作",
      "2026-12-28T10:56:22.000Z",
    );
    db.prepare(
      "INSERT INTO turns (session_id, turn_index, user_message, assistant_response, timestamp) VALUES (?, ?, ?, ?, ?)",
    ).run("cs-dbonly", 0, handoffUserText, reply, "2026-12-28T10:39:28.460Z");
    db.close();

    const saveOut = makeStream();
    const result = await handler(
      { command: "save", prompt: "bridge_test", model },
      { history },
      saveOut.stream,
      token,
    );
    const savedId = (result as any).metadata.savedSessionId as string;
    const file = path.join(paths.claudeProjectsDir, "-data2-demo", `${savedId}.jsonl`);
    const { session: savedSession } = await parseClaudeTranscript(file);
    const texts = savedSession.entries.map((e) => e.text);
    expect(texts).toContain("解释一下 score.py");
    expect(texts.some((t) => (t ?? "").includes("VS Code Marketplace"))).toBe(true);
    expect(texts).toContain("现在就开始操作");
    expect(texts).toContain("Done with the steps.");
    expect(savedSession.entries.some((e) => e.kind === "tool-call" && e.tool?.name === "read_file")).toBe(true);
    expect(saveOut.text()).toContain("cs-dbonly");
    expect(saveOut.text()).toContain("transcript-db-match");
  });

  it("/save gives a clear message for a session with no conversation content", async () => {
    const { handler, paths } = await setup();
    const model = makeModel();
    // Point the bound continuations at an existing but empty transcript.
    const dir = path.join(paths.claudeProjectsDir, "-data2-demo");
    await writeFile(
      path.join(dir, "empty-sess.jsonl"),
      [
        { type: "last-prompt", sessionId: "empty-sess" },
        { type: "system", subtype: "local_command", content: "<command-name>/resume</command-name>", sessionId: "empty-sess" },
      ].map((l) => JSON.stringify(l)).join("\n") + "\n",
    );
    const contDir = path.join(paths.extensionStorageDir, "continuations");
    await mkdir(contDir, { recursive: true });
    await writeFile(
      path.join(contDir, "empty-sess.json"),
      JSON.stringify({
        sessionId: "empty-sess",
        cwd: "/data2/demo",
        entries: [],
        lastHandoffAt: "2026-12-28T10:29:12.714Z",
        updatedAt: "2026-12-28T10:29:12.715Z",
      }),
    );
    const out = makeStream();
    const result = await handler(
      { command: "save", prompt: "bridge_test", model },
      { history: [{ prompt: "/open empty-sess" }, { response: [{ value: { value: "<!-- claude2copilot:session=empty-sess -->" } }] }] },
      out.stream,
      token,
    );
    expect(result).toBeUndefined();
    expect(out.text()).toContain("Cannot save");
    expect(out.text()).toContain("no conversation content");
  });

  it("reports model failures instead of staying silent", async () => {
    const { handler } = await setup();
    const failing = makeModel([], new Error("provider said no"));
    const open = makeStream();
    await handler({ command: "open", prompt: "sess-1", model: failing }, { history: [] }, open.stream, token);
    const history = [{ response: [{ value: { value: open.text() } }] }];
    const out = makeStream();
    await handler({ command: undefined, prompt: "hi", model: failing }, { history }, out.stream, token);
    expect(out.text()).toContain("Model request failed (GPT Test)");
    expect(out.text()).toContain("provider said no");
  });

  it("/diagnose reports the selected model and its response", async () => {
    const { handler } = await setup();
    const model = makeModel(["OK"]);
    const out = makeStream();
    await handler({ command: "diagnose", prompt: "", model }, { history: [] }, out.stream, token);
    expect(out.text()).toContain("vendor=`copilot`");
    expect(out.text()).toContain("Response: `OK`");
  });
});
