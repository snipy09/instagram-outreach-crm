import axios from 'axios';
import { Logger } from './logger';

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
    const discordUrl = process.env.DISCORD_WEBHOOK_URL || process.env.LEAD_WEBHOOK_URL;
    const slackUrl = process.env.SLACK_WEBHOOK_URL;
    const tgToken = process.env.TELEGRAM_BOT_TOKEN;
    const tgChatId = process.env.TELEGRAM_CHAT_ID;
    const genericUrl = process.env.GENERIC_WEBHOOK_URL;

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
}
