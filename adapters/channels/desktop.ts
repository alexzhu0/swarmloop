import { spawn } from "node:child_process";
import type { ApprovalCard } from "../../kernel/types.ts";

export interface ChannelNotifier {
  notifyCard(card: ApprovalCard, dashboardUrl: string): Promise<void> | void;
}

export class DesktopChannel implements ChannelNotifier {
  readonly enabled: boolean;

  constructor(options?: { enabled?: boolean }) {
    const isCi = process.env.CI === "1" || process.env.CI === "true";
    this.enabled = options?.enabled ?? !isCi;
  }

  notifyCard(card: ApprovalCard, dashboardUrl: string): void {
    if (!this.enabled) return;
    const title = `Swarmloop · ${card.title}`;
    const body = `${card.text} (${dashboardUrl})`;

    if (process.platform === "darwin") {
      const script = `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`;
      const child = spawn("osascript", ["-e", script], {
        stdio: "ignore",
        detached: true,
      });
      child.unref();
      return;
    }

    if (process.platform === "linux") {
      const child = spawn("notify-send", [title, body], {
        stdio: "ignore",
        detached: true,
      });
      child.unref();
    }
  }
}
