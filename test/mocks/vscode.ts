// Minimal vscode API mock for Vitest integration tests of extension modules.

type QuickPickHandler = (items: any[]) => any;

export const quickPickQueue: QuickPickHandler[] = [];
export const executedCommands: Array<{ command: string; args: unknown[] }> = [];
export const logLines: string[] = [];

export interface RegisteredParticipant {
  id: string;
  handler: (request: any, context: any, stream: any, token: any) => any;
  dispose: () => void;
}

let lastParticipant: RegisteredParticipant | undefined;
export function getLastParticipant(): RegisteredParticipant | undefined {
  return lastParticipant;
}

export const chat = {
  createChatParticipant(id: string, handler: RegisteredParticipant["handler"]): RegisteredParticipant {
    lastParticipant = { id, handler, dispose: () => {} };
    return lastParticipant;
  },
};

const commandsMap = new Map<string, (...args: any[]) => any>();

export const commands = {
  registerCommand(command: string, callback: (...args: any[]) => any) {
    commandsMap.set(command, callback);
    return { dispose: () => commandsMap.delete(command) };
  },
  getCommand(command: string) {
    return commandsMap.get(command);
  },
  async executeCommand(command: string, ...args: unknown[]) {
    executedCommands.push({ command, args });
    return undefined;
  },
};

export const window = {
  async showQuickPick(items: any[] | Promise<any[]>) {
    const resolved = await items;
    const handler = quickPickQueue.shift();
    if (!handler) return undefined;
    return handler(resolved);
  },
  async showWarningMessage(_msg: string) {
    return undefined;
  },
  async showInformationMessage(_msg: string) {
    return undefined;
  },
  async showErrorMessage(_msg: string) {
    return undefined;
  },
  createOutputChannel(_name: string) {
    return {
      appendLine(line: string) {
        logLines.push(line);
      },
      show() {},
      dispose() {},
    };
  },
};

export const env = {
  clipboard: {
    text: "",
    async writeText(text: string) {
      this.text = text;
    },
  },
};

export class ThemeIcon {
  constructor(public readonly id: string) {}
}

export class LanguageModelError extends Error {
  code?: string;
}

export class LanguageModelChatMessage {
  static User(content: string) {
    return { role: "user" as const, content };
  }
  static Assistant(content: string) {
    return { role: "assistant" as const, content };
  }
}

export const lm = {
  async selectChatModels() {
    return [];
  },
};
