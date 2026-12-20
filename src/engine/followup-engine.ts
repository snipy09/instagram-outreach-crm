import { getDb, getProspectByUsername, getWorkspaceSettings, updateProspect, addProspectEvent, type ProspectRow } from '../storage/db';
import { telemetryBus } from '../utils/event-bus';
import { renderAppointmentScript } from '../utils/lead-helpers';
import type { DMSweepResult } from './dm-engine';

export class FollowUpEngine {
  /**
   * Sync incoming DM replies back to the persistent prospects pipeline so an
   * interested reply immediately takes priority over cold outreach and
   * pre-populates your exact Message 2 script reply.
   */
  static syncInboundReplies(sweep: DMSweepResult): void {
    const ws = getWorkspaceSettings();
    for (const item of sweep.outcomes) {
      if (item.outcome !== 'REPLIED' && item.outcome !== 'ESCALATED_HOT_LEAD') continue;
      const prospect = getProspectByUsername(item.sender);
      if (!prospect) continue;

      const nowIso = new Date().toISOString();
      let nextStage: ProspectRow['stage'] = 'REPLIED';
      if (item.intent === 'HOT_LEAD') nextStage = 'CALL_REQUESTED';
      else if (item.intent === 'WARM_LEAD') nextStage = 'INTERESTED';
      else if (item.intent === 'SPAM' || item.intent === 'ABUSE') nextStage = 'NOT_INTERESTED';

      const msg2Draft = (nextStage === 'REPLIED' || nextStage === 'INTERESTED' || nextStage === 'CALL_REQUESTED')
        ? renderAppointmentScript(2, prospect, ws).text
        : undefined;

      const prevNotes = (prospect.notes || '').trim();
      const replyNote = item.lastMessage
        ? `Their reply: "${item.lastMessage.slice(0, 220)}"`
        : '';
      const updatedNotes = replyNote && !prevNotes.includes(replyNote)
        ? [replyNote, prevNotes].filter(Boolean).join('\n')
        : undefined;

      updateProspect(prospect.id, {
        stage: nextStage,
        next_followup_at: null,
        unfollow_eligible_at: null,
        last_replied_at: nowIso,
        draft_message: msg2Draft ?? prospect.draft_message,
        notes: updatedNotes ?? prospect.notes,
      });
      addProspectEvent(
        prospect.id,
        prospect.assigned_account_id,
        'INBOUND_REPLY',
        `Reply (${item.intent || 'UNKNOWN'}) -> ${nextStage}${item.lastMessage ? `: "${item.lastMessage.slice(0, 90)}"` : ''}`
      );
      telemetryBus.publish('prospect_update', { id: prospect.id, username: prospect.username, stage: nextStage });
    }
  }

  /**
   * Return prospects whose follow-up timer has matured and who have not declined.
   */
  static getDueFollowUps(accountId?: string, limit = 10): ProspectRow[] {
    const db = getDb();
    if (accountId) {
      return db
        .prepare(
          `SELECT * FROM prospects
           WHERE stage IN ('WAITING_FOR_REPLY', 'FOLLOW_UP_PENDING')
             AND followup_count < 2
             AND assigned_account_id = ?
             AND next_followup_at IS NOT NULL
             AND datetime(next_followup_at) <= datetime('now')
           ORDER BY datetime(next_followup_at) ASC LIMIT ?`
        )
        .all(accountId, limit) as ProspectRow[];
    }
    return db
      .prepare(
        `SELECT * FROM prospects
         WHERE stage IN ('WAITING_FOR_REPLY', 'FOLLOW_UP_PENDING')
           AND followup_count < 2
           AND next_followup_at IS NOT NULL
           AND datetime(next_followup_at) <= datetime('now')
         ORDER BY datetime(next_followup_at) ASC LIMIT ?`
      )
      .all(limit) as ProspectRow[];
  }
}
