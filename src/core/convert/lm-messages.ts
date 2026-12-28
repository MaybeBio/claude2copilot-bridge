import type { CanonicalEntry } from "../model";

export interface LmMessage {
  role: "user" | "assistant";
  text: string;
}

function argsText(args: unknown): string {
  if (args === undefined) return "";
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * Convert canonical entries into a structured multi-turn chat for the VS Code
 * Language Model API. Tool calls/results stay attached to the assistant turn as
 * compact text instead of being flattened into one prompt blob.
 */
export function entriesToLmMessages(entries: CanonicalEntry[]): LmMessage[] {
  const out: LmMessage[] = [];
  const push = (role: LmMessage["role"], text: string): void => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.text += `\n\n${trimmed}`;
    else out.push({ role, text: trimmed });
  };

  for (const entry of entries) {
    switch (entry.kind) {
      case "text":
        if (entry.role === "user" || entry.role === "assistant") {
          push(entry.role, entry.text ?? "");
        }
        break;
      case "reasoning":
        // Reasoning is shown in the UI but omitted from the model input to save context.
        break;
      case "tool-call": {
        const tool = entry.tool;
        const name = tool?.name ?? "tool";
        const args = clip(argsText(tool?.arguments), 400);
        const status = tool?.success === false ? "error" : "ok";
        const result = clip(tool?.result ?? "", 1200);
        push(
          "assistant",
          `[tool ${name}] ${args}\n[tool result: ${status}]${result ? `\n${result}` : ""}`,
        );
        break;
      }
      case "tool-result": {
        const tool = entry.tool;
        const status = tool?.success === false ? "error" : "ok";
        push(
          "user",
          `[tool result: ${status}]\n${clip(tool?.result ?? "", 1200)}`,
        );
        break;
      }
      default:
        break;
    }
  }
  return out;
}

/** Fit messages into a character budget, keeping the first user message and recent turns. */
export function fitLmMessages(
  messages: LmMessage[],
  maxChars: number,
): { messages: LmMessage[]; omitted: number } {
  if (maxChars <= 0) return { messages: [], omitted: messages.length };
  const total = messages.reduce((sum, m) => sum + m.text.length, 0);
  if (total <= maxChars) return { messages, omitted: 0 };

  const marker = "[earlier conversation omitted to fit the model context window]";
  const firstUserIndex = messages.findIndex((m) => m.role === "user");
  let head: LmMessage[] = [];
  if (firstUserIndex >= 0) {
    const original = messages[firstUserIndex];
    const headMax = Math.max(40, Math.min(original.text.length, Math.floor(maxChars * 0.4)));
    const text =
      original.text.length > headMax ? `${original.text.slice(0, headMax - 1)}…` : original.text;
    head = [{ role: original.role, text }];
  }
  const rest = messages.filter((_, i) => i !== firstUserIndex);
  const headChars = head.reduce((s, m) => s + m.text.length, 0);
  const markerChars = marker.length + 4;
  let budget = maxChars - headChars - markerChars;
  const tail: LmMessage[] = [];
  for (let i = rest.length - 1; i >= 0; i--) {
    const m = rest[i];
    if (m.text.length > budget) {
      if (tail.length === 0 && budget >= 40) {
        tail.unshift({ role: m.role, text: `${m.text.slice(0, budget - 1)}…` });
        budget = 0;
      }
      break;
    }
    tail.unshift(m);
    budget -= m.text.length;
  }
  const omitted = rest.length - tail.length;
  if (omitted === 0 && head.length === 0 && tail.length === messages.length) {
    return { messages, omitted: 0 };
  }
  const result = [...head];
  if (omitted > 0) result.push({ role: "assistant", text: marker });
  result.push(...tail);
  return { messages: result, omitted };
}
