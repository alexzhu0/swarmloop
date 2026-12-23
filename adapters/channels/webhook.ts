import http from "node:http";
import https from "node:https";
import type { ApprovalCard } from "../../kernel/types.ts";
import type { ChannelNotifier } from "./desktop.ts";

export type WebhookTemplate = "generic" | "feishu" | "slack" | "discord";

export interface WebhookChannelOptions {
  url: string;
  template?: WebhookTemplate;
  headers?: Record<string, string>;
}

export function buildWebhookPayload(
  card: ApprovalCard,
  dashboardUrl: string,
  template: WebhookTemplate,
): Record<string, unknown> {
  const link = `${dashboardUrl}/#swarm=${encodeURIComponent(card.swarmId)}`;
  const optionList = card.options.map((o, i) => `${i + 1}. ${o}`).join("\n");

  switch (template) {
    case "feishu":
      return {
        msg_type: "interactive",
        card: {
          header: {
            title: { tag: "plain_text", content: `Swarmloop Approval · ${card.title}` },
            template: card.kind === "circuit_breaker" ? "red" : "blue",
          },
          elements: [
            {
              tag: "markdown",
              content: `**Swarm**: \`${card.swarmId}\` · **Requested by**: \`@${card.memberName}\`\n\n${card.text}\n\n**Options**:\n${optionList}`,
            },
            {
              tag: "action",
              actions: [
                {
                  tag: "button",
                  text: { tag: "plain_text", content: "Open Dashboard" },
                  type: "primary",
                  url: link,
                },
              ],
            },
          ],
        },
      };

    case "slack":
      return {
        text: `[Swarmloop · ${card.title}] ${card.text}`,
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*Swarmloop · ${card.title}*\nSwarm \`${card.swarmId}\` (@${card.memberName})\n${card.text}\nOptions: ${card.options.join(" | ")}\n<${link}|Open Dashboard>`,
            },
          },
        ],
      };

    case "discord":
      return {
        content: `**Swarmloop · ${card.title}** (Swarm \`${card.swarmId}\`, @${card.memberName})\n${card.text}\nOptions: ${card.options.join(" | ")}\n${link}`,
      };

    case "generic":
    default:
      return {
        event: "card_asked",
        card,
        dashboardUrl: link,
      };
  }
}

export class WebhookChannel implements ChannelNotifier {
  readonly url: string;
  readonly template: WebhookTemplate;
  readonly headers: Record<string, string>;

  constructor(options: WebhookChannelOptions) {
    this.url = options.url;
    this.template = options.template ?? "generic";
    this.headers = options.headers ?? {};
  }

  async notifyCard(card: ApprovalCard, dashboardUrl: string): Promise<void> {
    const payload = JSON.stringify(buildWebhookPayload(card, dashboardUrl, this.template));
    const parsed = new URL(this.url);
    const transport = parsed.protocol === "https:" ? https : http;

    await new Promise<void>((resolve, reject) => {
      const req = transport.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port,
          path: parsed.pathname + parsed.search,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
            ...this.headers,
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve());
        },
      );
      req.on("error", reject);
      req.write(payload);
      req.end();
    });
  }
}
