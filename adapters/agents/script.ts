import type { AgentAdapter, AgentTurnInput, AgentTurnOutput } from "./types.ts";

export type ScriptTurnHandler = (input: AgentTurnInput) => Promise<AgentTurnOutput> | AgentTurnOutput;

const handlers = new Map<string, ScriptTurnHandler>();

export function registerScriptHandler(name: string, handler: ScriptTurnHandler): () => void {
  handlers.set(name, handler);
  return () => {
    if (handlers.get(name) === handler) {
      handlers.delete(name);
    }
  };
}

export function clearScriptHandlers(): void {
  handlers.clear();
}

export const scriptAdapter: AgentAdapter = {
  driver: "script",
  supportsSameProfileFork: true,
  async runTurn(input: AgentTurnInput): Promise<AgentTurnOutput> {
    const handlerName =
      typeof input.profile.config?.handler === "string"
        ? input.profile.config.handler
        : "default";
    const handler = handlers.get(handlerName) ?? handlers.get("default");
    if (!handler) {
      return {
        text: `[@${input.memberName}] No script handler '${handlerName}' registered.`,
      };
    }
    return await handler(input);
  },
};
