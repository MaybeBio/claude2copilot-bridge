import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import type { ClaudeSessionRef } from "../../core/claude/reader";
import { discoverClaudeSessions, parseClaudeTranscript } from "../../core/claude/reader";
import { writeClaudeSession } from "../../core/claude/writer";
import { entriesToLmMessages, fitLmMessages } from "../../core/convert/lm-messages";
import type { CanonicalEntry, CanonicalSession, ConversionIssue } from "../../core/model";
import {
  loadContinuation,
  saveContinuation,
  type ContinuationRecord,
} from "../../core/sync/continuations";
import { loadManifest, saveManifest, sessionFingerprint } from "../../core/sync/manifest";
import type { BridgeConfig } from "../config";
import { log } from "../log";
import type { ExtensionPaths } from "../paths";
import { buildClaudeTree } from "../views/tree-model";

export interface BridgeChatDeps {
  getPaths: () => ExtensionPaths;
  getConfig: () => BridgeConfig;
}

interface ActiveSession {
  ref: ClaudeSessionRef;
  merged: CanonicalSession;
  appended: CanonicalEntry[];
}

function nowIso(): string {
  return new Date().toISOString();
}

function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, "_");
}

function nextEntryId(entries: CanonicalEntry[]): string {
  let max = -1;
  for (const e of entries) {
    const m = /^e(\d+)$/.exec(e.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `e${max + 1}`;
}

function serializeEntries(entries: CanonicalEntry[]): unknown[] {
  return entries.map((e) => ({
    id: e.id,
    role: e.role,
    kind: e.kind,
    text: e.text,
    timestamp: e.timestamp,
    tool: e.tool,
    model: e.model,
  }));
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: string }).code;
    return code ? `${err.message} (${code})` : err.message;
  }
  return String(err);
}

export class BridgeChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "claude2copilot.bridgeChat";

  private view?: vscode.WebviewView;
  private selectedModelId?: string;
  private active?: ActiveSession;
  private streaming = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly deps: BridgeChatDeps,
  ) {
    this.selectedModelId = context.globalState.get<string>("claude2copilot.selectedModelId");
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.renderHtml(view.webview);
    view.webview.onDidReceiveMessage((msg) => {
      void this.onMessage(msg);
    });
    view.onDidChangeVisibility(() => {
      if (view.visible) void this.sendInit();
    });
  }

  async openSession(ref: ClaudeSessionRef): Promise<void> {
    await this.loadSession(ref);
    try {
      await vscode.commands.executeCommand("claude2copilot.bridgeChat.focus");
    } catch {
      // view focus is best-effort
    }
    this.post({ type: "session", session: this.active ? this.serializeSession(this.active) : null });
  }

  private async loadSession(ref: ClaudeSessionRef): Promise<void> {
    const paths = this.deps.getPaths();
    const { session } = await parseClaudeTranscript(ref.path);
    const cont = await loadContinuation(paths.extensionStorageDir, session.sourceSessionId);
    const appended = cont?.entries ?? [];
    const baseEntries: CanonicalEntry[] = session.entries.map((e, i) => ({ ...e, id: e.id || `e${i}` }));
    const baseIds = new Set(baseEntries.map((e) => e.id));
    const fixedAppended: CanonicalEntry[] = [];
    for (const entry of appended) {
      const id = entry.id && !baseIds.has(entry.id) ? entry.id : nextEntryId([...baseEntries, ...fixedAppended]);
      fixedAppended.push({ ...entry, id });
    }
    const merged: CanonicalSession = {
      ...session,
      entries: [...baseEntries, ...fixedAppended],
    };
    this.active = { ref, merged, appended: fixedAppended };
  }

  private serializeSession(active: ActiveSession) {
    return {
      sessionId: active.merged.sourceSessionId,
      title: active.merged.title ?? active.ref.title ?? active.merged.sourceSessionId,
      cwd: active.merged.cwd,
      model: active.merged.model,
      path: active.ref.path,
      entries: serializeEntries(active.merged.entries),
    };
  }

  private post(message: unknown): void {
    void this.view?.webview.postMessage(message);
  }

  private async listSessions(): Promise<unknown[]> {
    const paths = this.deps.getPaths();
    const refs = await discoverClaudeSessions(paths.claudeProjectsDir);
    return buildClaudeTree(refs).map((group) => ({
      slug: group.slug,
      cwd: group.cwd,
      sessions: group.sessions.map((s) => ({
        sessionId: s.sessionId,
        path: s.path,
        title: s.title ?? s.sessionId,
        updatedAt: s.updatedAt,
      })),
    }));
  }

  private async listModels(): Promise<Array<Record<string, unknown>>> {
    try {
      const models = await vscode.lm.selectChatModels();
      log(`bridge-chat models: ${models.length} (${models.map((m) => `${m.vendor}/${m.name}`).join(", ")})`);
      return models.map((m) => ({
        id: m.id,
        name: m.name,
        vendor: m.vendor,
        family: m.family,
        maxInputTokens: m.maxInputTokens,
      }));
    } catch (err) {
      this.post({ type: "error", message: `Cannot list language models: ${errorMessage(err)}` });
      return [];
    }
  }

  private async sendInit(): Promise<void> {
    const [projects, models] = await Promise.all([this.listSessions(), this.listModels()]);
    this.post({
      type: "init",
      projects,
      models,
      selectedModelId: this.selectedModelId,
      activeSessionId: this.active?.merged.sourceSessionId,
    });
  }

  private async onMessage(msg: any): Promise<void> {
    switch (msg?.type) {
      case "ready":
        await this.sendInit();
        if (this.active) this.post({ type: "session", session: this.serializeSession(this.active) });
        break;
      case "refreshSessions":
        this.post({ type: "sessions", projects: await this.listSessions() });
        break;
      case "refreshModels":
        this.post({ type: "models", models: await this.listModels() });
        break;
      case "selectModel":
        if (typeof msg.modelId === "string" && msg.modelId) {
          this.selectedModelId = msg.modelId;
          await this.context.globalState.update("claude2copilot.selectedModelId", msg.modelId);
        }
        break;
      case "openSession": {
        const paths = this.deps.getPaths();
        let ref: ClaudeSessionRef | undefined;
        const refs = await discoverClaudeSessions(paths.claudeProjectsDir);
        if (typeof msg.path === "string") ref = refs.find((r) => r.path === msg.path);
        if (!ref && typeof msg.sessionId === "string") {
          ref = refs.find((r) => r.sessionId === msg.sessionId);
        }
        if (!ref && typeof msg.sessionId === "string") {
          // Session may no longer exist on disk; fall back to its continuation copy.
          const cont = await loadContinuation(paths.extensionStorageDir, msg.sessionId);
          if (cont) {
            const entries = cont.entries;
            this.active = {
              ref: { sessionId: msg.sessionId, path: "", projectSlug: "", mtimeMs: 0, size: 0 },
              merged: {
                source: "claude",
                sourceSessionId: msg.sessionId,
                title: cont.title,
                cwd: cont.cwd,
                model: cont.model,
                entries,
              },
              appended: entries,
            };
            this.post({ type: "session", session: this.serializeSession(this.active) });
            break;
          }
        }
        if (!ref) {
          this.post({ type: "error", message: "Session not found" });
          break;
        }
        await this.loadSession(ref);
        if (this.active) this.post({ type: "session", session: this.serializeSession(this.active) });
        break;
      }
      case "send":
        await this.handleSend(String(msg.text ?? ""), typeof msg.modelId === "string" ? msg.modelId : this.selectedModelId);
        break;
      case "export":
        await this.handleExport();
        break;
    }
  }

  private async handleSend(text: string, modelId?: string): Promise<void> {
    if (this.streaming) return;
    if (!this.active) {
      this.post({ type: "error", message: "Open a Claude Code session first" });
      return;
    }
    const trimmed = text.trim();
    if (!trimmed) return;
    if (!modelId) {
      this.post({ type: "error", message: "No model selected. Pick a model from the dropdown." });
      return;
    }

    let model: vscode.LanguageModelChat | undefined;
    try {
      const models = await vscode.lm.selectChatModels();
      model = models.find((m) => m.id === modelId);
      log(`bridge-chat send model=${model?.name ?? modelId} availableModels=${models.map((m) => `${m.vendor}/${m.name}`).join(",")}`);
      if (!model) {
        this.post({
          type: "error",
          message: `Selected model is not available anymore (${modelId}). Click Refresh models and pick another.`,
        });
        return;
      }

      this.streaming = true;
      const paths = this.deps.getPaths();
      const userEntry: CanonicalEntry = {
        id: nextEntryId(this.active.merged.entries),
        role: "user",
        kind: "text",
        text: trimmed,
        timestamp: nowIso(),
      };
      this.active.merged.entries.push(userEntry);
      this.active.appended.push(userEntry);
      await this.persistContinuation(model.name);

      const rawMessages = entriesToLmMessages(this.active.merged.entries);
      const budgetChars = Math.max(2000, model.maxInputTokens * 3);
      const { messages, omitted } = fitLmMessages(rawMessages, budgetChars);
      if (omitted > 0) {
        this.post({
          type: "notice",
          message: `${omitted} earlier messages omitted to fit ${model.name} context window`,
        });
      }
      const lmMessages = messages.map((m) =>
        m.role === "user"
          ? vscode.LanguageModelChatMessage.User(m.text)
          : vscode.LanguageModelChatMessage.Assistant(m.text),
      );

      const cts = new vscode.CancellationTokenSource();
      let full = "";
      try {
        const response = await model.sendRequest(lmMessages, {}, cts.token);
        for await (const chunk of response.text) {
          if (!chunk) continue;
          full += chunk;
          this.post({ type: "assistantDelta", text: chunk });
        }
      } finally {
        cts.dispose();
      }

      const assistantEntry: CanonicalEntry = {
        id: nextEntryId(this.active.merged.entries),
        role: "assistant",
        kind: "text",
        text: full,
        timestamp: nowIso(),
        model: model.name,
      };
      this.active.merged.entries.push(assistantEntry);
      this.active.appended.push(assistantEntry);
      this.active.merged.model = model.name;
      await this.persistContinuation(model.name);
      log(`bridge-chat reply model=${model.name} chars=${full.length}`);
      this.post({
        type: "assistantDone",
        entry: serializeEntries([assistantEntry])[0],
        model: model.name,
      });
    } catch (err) {
      log(`bridge-chat model call failed: ${errorMessage(err)}`);
      this.post({
        type: "error",
        message:
          `Model request failed (${model?.name ?? modelId}): ${errorMessage(err)}. ` +
          "Check that the selected model/provider is signed in and available in this VS Code window.",
      });
    } finally {
      this.streaming = false;
    }
  }

  private async persistContinuation(modelName?: string): Promise<void> {
    if (!this.active) return;
    const paths = this.deps.getPaths();
    const record: ContinuationRecord = {
      sessionId: this.active.merged.sourceSessionId,
      title: this.active.merged.title,
      cwd: this.active.merged.cwd,
      model: modelName ?? this.active.merged.model,
      entries: this.active.appended,
      updatedAt: nowIso(),
    };
    await saveContinuation(paths.extensionStorageDir, record);
  }

  private async handleExport(): Promise<void> {
    try {
      if (!this.active) {
        this.post({ type: "error", message: "Open a Claude Code session first" });
        return;
      }
      const paths = this.deps.getPaths();
      if (!this.active.merged.cwd) {
        this.post({
          type: "error",
          message: "Session has no cwd; cannot export to a Claude Code project directory.",
        });
        return;
      }
      const issues: ConversionIssue[] = [];
      const result = await writeClaudeSession(paths.claudeProjectsDir, this.active.merged);
      issues.push(...result.issues);
      const manifest = await loadManifest(paths.manifestPath);
      manifest.imports[result.sessionId] = {
        claudeSessionId: result.sessionId,
        fingerprint: sessionFingerprint(this.active.merged),
        importedAt: nowIso(),
      };
      await saveManifest(paths.manifestPath, manifest);
      this.post({ type: "exported", path: result.path, sessionId: result.sessionId, issues });
      void vscode.window.showInformationMessage(`Saved continuation to ${result.path}`);
    } catch (err) {
      this.post({ type: "error", message: `Export failed: ${errorMessage(err)}` });
    }
  }

  private renderHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString("base64");
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: var(--vscode-sideBar-background); display: flex; height: 100vh; overflow: hidden; }
  .sidebar { width: 36%; min-width: 180px; max-width: 420px; border-right: 1px solid var(--vscode-panel-border); display: flex; flex-direction: column; }
  .main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
  .bar { display: flex; gap: 6px; align-items: center; padding: 6px 8px; border-bottom: 1px solid var(--vscode-panel-border); }
  .bar h2 { font-size: 12px; margin: 0; flex: 1; text-transform: uppercase; opacity: .8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 3px 8px; cursor: pointer; border-radius: 2px; }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button:disabled { opacity: .5; cursor: default; }
  select { background: var(--vscode-dropdown-background); color: var(--vscode-dropdown-foreground); border: 1px solid var(--vscode-dropdown-border); padding: 2px 4px; max-width: 180px; }
  .sessions { overflow-y: auto; flex: 1; padding: 4px; }
  .project { margin-bottom: 6px; }
  .project-title { font-weight: 600; font-size: 11px; padding: 3px 4px; opacity: .85; word-break: break-all; }
  .session-item { padding: 4px 6px; cursor: pointer; border-radius: 2px; display: flex; flex-direction: column; }
  .session-item:hover { background: var(--vscode-list-hoverBackground); }
  .session-item.active { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
  .session-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .session-time { font-size: 10px; opacity: .65; }
  .messages { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
  .msg { padding: 6px 9px; border-radius: 4px; white-space: pre-wrap; word-break: break-word; max-width: 92%; }
  .msg.user { align-self: flex-end; background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border); }
  .msg.assistant { align-self: flex-start; background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-panel-border); }
  .msg.reasoning { align-self: flex-start; opacity: .75; font-style: italic; font-size: 11px; }
  .msg.streaming::after { content: " ▍"; }
  .meta { font-size: 10px; opacity: .6; margin-bottom: 2px; }
  details { align-self: stretch; border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 4px 8px; font-size: 11px; }
  details pre { white-space: pre-wrap; word-break: break-word; margin: 4px 0; max-height: 180px; overflow: auto; }
  .composer { border-top: 1px solid var(--vscode-panel-border); padding: 8px; display: flex; flex-direction: column; gap: 6px; }
  textarea { width: 100%; box-sizing: border-box; min-height: 56px; max-height: 160px; resize: vertical; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 6px; font-family: inherit; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
  .status { font-size: 11px; opacity: .8; overflow: hidden; text-overflow: ellipsis; }
  .status.error { color: var(--vscode-errorForeground); }
  .empty { opacity: .65; padding: 20px; text-align: center; }
</style>
</head>
<body>
  <div class="sidebar">
    <div class="bar"><h2>Claude Code Sessions</h2><button id="refreshSessions" title="Refresh sessions">↻</button></div>
    <div id="sessions" class="sessions"><div class="empty">Loading…</div></div>
  </div>
  <div class="main">
    <div class="bar">
      <h2 id="sessionTitle">Bridge Chat — pick a session</h2>
      <select id="modelSelect" title="Model used for replies"></select>
      <button id="refreshModels" title="Refresh models">↻</button>
      <button id="exportBtn" class="primary" title="Write this conversation (including new turns) to a new Claude Code session">Save to Claude</button>
    </div>
    <div id="messages" class="messages"><div class="empty">Select a Claude Code project and session on the left to browse its history and continue chatting with Copilot models.</div></div>
    <div class="composer">
      <textarea id="input" placeholder="Continue this conversation… (Enter to send, Shift+Enter for newline)"></textarea>
      <div class="row"><span id="status" class="status"></span><button id="sendBtn" class="primary">Send</button></div>
    </div>
  </div>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  const el = (id) => document.getElementById(id);
  const sessionsEl = el("sessions");
  const messagesEl = el("messages");
  const modelSelect = el("modelSelect");
  const input = el("input");
  const statusEl = el("status");
  const sendBtn = el("sendBtn");
  const exportBtn = el("exportBtn");
  const titleEl = el("sessionTitle");
  let projects = [];
  let models = [];
  let activePath = "";
  let streaming = false;
  let streamBubble = null;

  function setStatus(text, isError) {
    statusEl.textContent = text || "";
    statusEl.className = "status" + (isError ? " error" : "");
  }

  function renderSessions() {
    sessionsEl.textContent = "";
    if (!projects.length) {
      const d = document.createElement("div");
      d.className = "empty";
      d.textContent = "No Claude Code sessions found in ~/.claude/projects";
      sessionsEl.appendChild(d);
      return;
    }
    for (const group of projects) {
      const g = document.createElement("div");
      g.className = "project";
      const t = document.createElement("div");
      t.className = "project-title";
      t.textContent = group.cwd || group.slug;
      g.appendChild(t);
      for (const s of group.sessions) {
        const item = document.createElement("div");
        item.className = "session-item" + (s.path === activePath ? " active" : "");
        item.title = s.path;
        const st = document.createElement("div");
        st.className = "session-title";
        st.textContent = s.title || s.sessionId;
        const tm = document.createElement("div");
        tm.className = "session-time";
        tm.textContent = (s.updatedAt || "").slice(0, 16).replace("T", " ");
        item.appendChild(st);
        item.appendChild(tm);
        item.onclick = () => {
          activePath = s.path;
          renderSessions();
          vscode.postMessage({ type: "openSession", sessionId: s.sessionId, path: s.path });
        };
        g.appendChild(item);
      }
      sessionsEl.appendChild(g);
    }
  }

  function renderModels(selectedId) {
    modelSelect.textContent = "";
    if (!models.length) {
      const o = document.createElement("option");
      o.value = "";
      o.textContent = "No models available";
      modelSelect.appendChild(o);
      setStatus("No language models returned by VS Code. Sign in to Copilot or check your model provider extensions.", true);
      return;
    }
    for (const m of models) {
      const o = document.createElement("option");
      o.value = m.id;
      o.textContent = m.vendor + " / " + m.name;
      modelSelect.appendChild(o);
    }
    const saved = selectedId || vscode.getState()?.modelId;
    const found = models.find((m) => m.id === saved);
    if (found) modelSelect.value = found.id;
    else {
      const preferred = models.find((m) => /copilot/i.test(m.vendor)) || models[0];
      modelSelect.value = preferred.id;
    }
  }

  function addMeta(bubble, meta) {
    if (!meta) return;
    const m = document.createElement("div");
    m.className = "meta";
    m.textContent = meta;
    bubble.appendChild(m);
  }

  function addMessage(entry) {
    if (entry.kind === "reasoning") {
      const d = document.createElement("details");
      const s = document.createElement("summary");
      s.textContent = "reasoning";
      const p = document.createElement("div");
      p.textContent = entry.text || "";
      d.appendChild(s); d.appendChild(p);
      messagesEl.appendChild(d);
      return;
    }
    if (entry.kind === "tool-call" || entry.kind === "tool-result") {
      const tool = entry.tool || {};
      const d = document.createElement("details");
      const s = document.createElement("summary");
      const status = tool.success === false ? "error" : (tool.result !== undefined ? "done" : "call");
      s.textContent = "tool: " + (tool.name || tool.callId || "tool") + " (" + status + ")";
      d.appendChild(s);
      const pre = document.createElement("pre");
      pre.textContent = JSON.stringify({ arguments: tool.arguments, result: tool.result }, null, 2);
      d.appendChild(pre);
      messagesEl.appendChild(d);
      return;
    }
    if (entry.kind === "attachment" || entry.kind === "unknown") {
      const d = document.createElement("div");
      d.className = "msg reasoning";
      d.textContent = "[" + entry.kind + "] " + (entry.text || "");
      messagesEl.appendChild(d);
      return;
    }
    const bubble = document.createElement("div");
    bubble.className = "msg " + (entry.role === "user" ? "user" : "assistant");
    if (entry.model) addMeta(bubble, "assistant · " + entry.model);
    const body = document.createElement("div");
    body.textContent = entry.text || "";
    bubble.appendChild(body);
    messagesEl.appendChild(bubble);
  }

  function renderSession(session) {
    activePath = session.path || activePath;
    titleEl.textContent = session.title || session.sessionId;
    exportBtn.disabled = !session.cwd;
    messagesEl.textContent = "";
    for (const entry of session.entries || []) addMessage(entry);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    renderSessions();
  }

  function send() {
    const text = input.value.trim();
    if (!text || streaming) return;
    if (!activePath) { setStatus("Select a session first", true); return; }
    const modelId = modelSelect.value;
    if (!modelId) { setStatus("No model selected", true); return; }
    vscode.setState({ modelId });
    addMessage({ role: "user", kind: "text", text });
    input.value = "";
    streamBubble = document.createElement("div");
    streamBubble.className = "msg assistant streaming";
    const body = document.createElement("div");
    streamBubble.appendChild(body);
    messagesEl.appendChild(streamBubble);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    streaming = true;
    sendBtn.disabled = true;
    setStatus("Thinking with " + (modelSelect.selectedOptions[0]?.textContent || "model") + "…", false);
    vscode.postMessage({ type: "send", text, modelId });
  }

  sendBtn.onclick = send;
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
  });
  el("refreshSessions").onclick = () => vscode.postMessage({ type: "refreshSessions" });
  el("refreshModels").onclick = () => vscode.postMessage({ type: "refreshModels" });
  modelSelect.onchange = () => {
    vscode.setState({ modelId: modelSelect.value });
    vscode.postMessage({ type: "selectModel", modelId: modelSelect.value });
  };
  exportBtn.onclick = () => vscode.postMessage({ type: "export" });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    switch (msg.type) {
      case "init":
        projects = msg.projects || [];
        models = msg.models || [];
        renderSessions();
        renderModels(msg.selectedModelId);
        break;
      case "sessions":
        projects = msg.projects || [];
        renderSessions();
        break;
      case "models":
        models = msg.models || [];
        renderModels(msg.selectedModelId || modelSelect.value);
        break;
      case "session":
        if (msg.session) renderSession(msg.session);
        break;
      case "assistantDelta":
        if (streamBubble) {
          streamBubble.firstChild.textContent += msg.text;
          messagesEl.scrollTop = messagesEl.scrollHeight;
        }
        break;
      case "assistantDone":
        if (streamBubble) {
          streamBubble.classList.remove("streaming");
          if (msg.model) addMeta(streamBubble, "assistant · " + msg.model);
          if (!streamBubble.firstChild.textContent) streamBubble.firstChild.textContent = "(empty response)";
        }
        streaming = false;
        sendBtn.disabled = false;
        streamBubble = null;
        setStatus("Ready", false);
        break;
      case "notice":
        setStatus(msg.message, false);
        break;
      case "error":
        if (streamBubble) {
          streamBubble.classList.remove("streaming");
          if (!streamBubble.firstChild.textContent) streamBubble.textContent = "[error] " + msg.message;
        }
        streaming = false;
        sendBtn.disabled = false;
        streamBubble = null;
        setStatus(msg.message, true);
        break;
      case "exported":
        setStatus("Saved to " + msg.path, false);
        break;
    }
  });

  vscode.postMessage({ type: "ready" });
})();
</script>
</body>
</html>`;
  }
}
