import axios from 'axios';
import { execFile } from 'child_process';
import { Logger } from './logger';

function getUiWebhooks(): { discord?: string; slack?: string; generic?: string } {
  if (process.env.NODE_ENV === 'test') return {};
  try {
    const { getWorkspaceSettings } = require('../storage/db');
    const ws = getWorkspaceSettings();
    return {
      discord: ws.webhookDiscord || undefined,
      slack: ws.webhookSlack || undefined,
      generic: ws.webhookGeneric || undefined,
    };
  } catch {
    return {};
  }
}

export interface HotLeadPayload {
  accountId: string;
  senderName: string;
  lastMessage: string;
  intent?: string;
  extractedBudget?: string;
}

export class Notifier {
  /**
   * Dispatch real-time hot lead notification to Discord, Slack, Telegram, or custom webhook.
   */
  static async notifyHotLead(lead: HotLeadPayload): Promise<boolean> {
    const uiHooks = getUiWebhooks();
    const discordUrl = process.env.DISCORD_WEBHOOK_URL || process.env.LEAD_WEBHOOK_URL || uiHooks.discord;
    const slackUrl = process.env.SLACK_WEBHOOK_URL || uiHooks.slack;
    const tgToken = process.env.TELEGRAM_BOT_TOKEN;
    const tgChatId = process.env.TELEGRAM_CHAT_ID;
    const genericUrl = process.env.GENERIC_WEBHOOK_URL || uiHooks.generic;

    let sent = false;

    // 1. Discord Webhook
    if (discordUrl) {
      try {
        await axios.post(discordUrl, {
          embeds: [{
            title: '🔥 Hot Lead Alert!',
            color: 0xef4444, // Red
            fields: [
              { name: 'Account', value: `@${lead.accountId}`, inline: true },
              { name: 'Lead', value: `[@${lead.senderName}](https://www.instagram.com/${lead.senderName}/)`, inline: true },
              { name: 'Intent', value: lead.intent || 'HOT_LEAD', inline: true },
              ...(lead.extractedBudget ? [{ name: 'Budget / Offer Mention', value: lead.extractedBudget, inline: false }] : []),
              { name: 'Latest Message', value: `"${lead.lastMessage || '(no message text)'}"` }
            ],
            footer: { text: 'Client Acquisition OS • Fast follow-up required' },
            timestamp: new Date().toISOString()
          }]
        }, { timeout: 8000 });
        sent = true;
      } catch (err: any) {
        Logger.error(`[Notifier] Discord alert failed: ${err.message}`);
      }
    }

    // 2. Slack Webhook
    if (slackUrl) {
      try {
        await axios.post(slackUrl, {
          text: `🔥 *HOT LEAD ALERT* on account *@${lead.accountId}*!\n*User:* @${lead.senderName}\n*Intent:* ${lead.intent || 'HOT_LEAD'}\n*Message:* "${lead.lastMessage}"\n👉 <https://www.instagram.com/direct/inbox/|Open Instagram Inbox>`
        }, { timeout: 8000 });
        sent = true;
      } catch (err: any) {
        Logger.error(`[Notifier] Slack alert failed: ${err.message}`);
      }
    }

    // 3. Telegram Bot
    if (tgToken && tgChatId) {
      try {
        const text = `🔥 *HOT LEAD ALERT*\n\n*Account:* @${lead.accountId}\n*Prospect:* @${lead.senderName}\n*Intent:* ${lead.intent || 'HOT_LEAD'}\n*Message:* "${lead.lastMessage}"\n\n[Open Direct Inbox](https://www.instagram.com/direct/inbox/)`;
        await axios.post(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
          chat_id: tgChatId,
          text,
          parse_mode: 'Markdown'
        }, { timeout: 8000 });
        sent = true;
      } catch (err: any) {
        Logger.error(`[Notifier] Telegram alert failed: ${err.message}`);
      }
    }

    // 4. Generic Webhook (e.g. Zapier, Make, n8n, Supabase Edge Functions)
    if (genericUrl) {
      try {
        await axios.post(genericUrl, {
          event: 'LEAD_ESCALATED',
          timestamp: new Date().toISOString(),
          lead
        }, { timeout: 8000 });
        sent = true;
      } catch (err: any) {
        Logger.error(`[Notifier] Generic webhook failed: ${err.message}`);
      }
    }

    return sent;
  }

  /**
   * Tell the operator that a worker hit a challenge wall and was parked.
   * Silence here is the dangerous failure mode: an account that keeps retrying
   * a wall gets suspended, so every configured channel gets the alert.
   */
  static async notifyChallenge(payload: {
    accountId: string;
    kind: string;
    url: string;
    evidence?: string[];
    screenshotPath?: string | null;
  }): Promise<boolean> {
    const uiHooks = getUiWebhooks();
    const discordUrl = process.env.DISCORD_WEBHOOK_URL || process.env.LEAD_WEBHOOK_URL || uiHooks.discord;
    const slackUrl = process.env.SLACK_WEBHOOK_URL || uiHooks.slack;
    const tgToken = process.env.TELEGRAM_BOT_TOKEN;
    const tgChatId = process.env.TELEGRAM_CHAT_ID;
    const genericUrl = process.env.GENERIC_WEBHOOK_URL || uiHooks.generic;

    const details = (payload.evidence || []).join(' | ') || 'no DOM evidence captured';
    const summary = [
      `🛑 *ACCOUNT PARKED* — @${payload.accountId} hit a ${payload.kind} wall.`,
      `URL: ${payload.url}`,
      `Evidence: ${details}`,
      payload.screenshotPath ? `Screenshot: ${payload.screenshotPath}` : null,
      `Action: clear the wall in the visible browser window (CHALLENGE_HANDOFF=true), or verify the account and reset its status from CHALLENGE.`,
    ].filter(Boolean).join('\n');

    let sent = false;

    // 0. Local Windows Desktop Alert (balloon notification + sound, skipped during unit tests)
    if (process.platform === 'win32' && process.env.NODE_ENV !== 'test' && process.env.IG_PACING_SCALE !== '0') {
      try {
        this.notifyWindowsDesktop(
          `Instagram AutoPilot Alert: @${payload.accountId}`,
          `Hit ${payload.kind} — worker stopped immediately. Check dashboard.`
        );
        sent = true;
      } catch (err: any) {
        Logger.warn(`[Notifier] Windows desktop alert failed: ${err.message}`);
      }
    }

    if (discordUrl) {
      try {
        await axios.post(discordUrl, {
          embeds: [{
            title: '🛑 Challenge detected — worker parked',
            color: 0xf59e0b,
            description: summary,
            fields: [
              { name: 'Account', value: `@${payload.accountId}`, inline: true },
              { name: 'Kind', value: payload.kind, inline: true },
            ],
            timestamp: new Date().toISOString(),
          }],
        }, { timeout: 8000 });
        sent = true;
      } catch (err: any) {
        Logger.error(`[Notifier] Discord challenge alert failed: ${err.message}`);
      }
    }

    if (slackUrl) {
      try {
        await axios.post(slackUrl, { text: summary }, { timeout: 8000 });
        sent = true;
      } catch (err: any) {
        Logger.error(`[Notifier] Slack challenge alert failed: ${err.message}`);
      }
    }

    if (tgToken && tgChatId) {
      try {
        await axios.post(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
          chat_id: tgChatId,
          text: summary,
          parse_mode: 'Markdown'
        }, { timeout: 8000 });
        sent = true;
      } catch (err: any) {
        Logger.error(`[Notifier] Telegram challenge alert failed: ${err.message}`);
      }
    }

    if (genericUrl) {
      try {
        await axios.post(genericUrl, {
          event: 'CHALLENGE_DETECTED',
          timestamp: new Date().toISOString(),
          challenge: payload,
        }, { timeout: 8000 });
        sent = true;
      } catch (err: any) {
        Logger.error(`[Notifier] Generic webhook challenge alert failed: ${err.message}`);
      }
    }

    return sent;
  }

  /** Show a non-blocking Windows system-tray balloon notification + warning sound. */
  private static notifyWindowsDesktop(title: string, message: string): void {
    const safeTitle = title.replace(/'/g, "''").slice(0, 60);
    const safeMsg = message.replace(/'/g, "''").slice(0, 200);
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type -AssemblyName System.Drawing',
      '[System.Media.SystemSounds]::Exclamation.Play()',
      '$n = New-Object System.Windows.Forms.NotifyIcon',
      '$n.Icon = [System.Drawing.SystemIcons]::Warning',
      '$n.Visible = $true',
      `$n.ShowBalloonTip(10000, '${safeTitle}', '${safeMsg}', [System.Windows.Forms.ToolTipIcon]::Warning)`,
      'Start-Sleep -Seconds 11',
      '$n.Dispose()',
    ].join('; ');
    const child = execFile('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', script], {
      windowsHide: true,
    });
    child.unref();
  }
}
