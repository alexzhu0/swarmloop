import { SwarmHttpClient } from "../../protocol/client.ts";
import { executeSwarmToolCall, MCP_TOOLS } from "../../cli/mcp.ts";

export interface PiToolDefinition {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    context?: unknown,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }>;
}

export interface PiExtensionAPI {
  registerTool(tool: PiToolDefinition): void;
}

/**
 * Native Pi Coding Agent Extension (`pi -e integrations/pi/swarmloop-extension.ts`).
 * Mounts `swarm`, `swarm_board`, and `swarm_wait` directly into Pi's in-process tool loop with zero MCP or external deps.
 */
export default function swarmloopPiExtension(pi: PiExtensionAPI): void {
  const apiUrl = process.env.SWARMLOOP_API_URL ?? "http://127.0.0.1:7788";
  const token = process.env.SWARMLOOP_TOKEN;
  const defaultSwarmId = process.env.SWARMLOOP_SWARM_ID;
  const client = new SwarmHttpClient({ apiUrl, token });

  const labels: Record<string, string> = {
    swarm: "Swarm Roster & Lifecycle",
    swarm_board: "Swarm Shared Board",
    swarm_wait: "Swarm Reactive Wait",
  };

  for (const spec of MCP_TOOLS) {
    pi.registerTool({
      name: spec.name,
      label: labels[spec.name] ?? spec.name,
      description: spec.description,
      parameters: spec.inputSchema as unknown as Record<string, unknown>,
      async execute(_toolCallId, params) {
        const outcome = await executeSwarmToolCall(
          { client, defaultSwarmId },
          spec.name,
          params ?? {},
        );
        return {
          content: [{ type: "text", text: outcome.text }],
          isError: outcome.isError ?? false,
        };
      },
    });
  }
}
