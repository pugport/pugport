import { z } from 'zod';
import { canAttachMod, type ModeBinding } from '../shared/conversation-modes.ts';
import { modReminderSchema, reminderDate, reminderDue, type ModReminderRecord } from '../shared/mod-reminders.ts';
import type { Conversation } from '../shared/types.ts';
import type { ConversationModes } from './conversation-modes.ts';
import { ModRunError } from './mod-runs.ts';
import type { WorkspaceStore } from './workspace-store.ts';

const bindingSchema = z.object({ instanceId: z.string().uuid() }).strict();
const setSchema = bindingSchema.extend({ reminder: modReminderSchema.nullable() });
const claimSchema = bindingSchema.extend({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

export class ModReminders {
  constructor(
    private readonly store: WorkspaceStore,
    private readonly modes: ConversationModes,
  ) {}

  private authorize(conversationId: string, instanceId: string) {
    const conversation = this.store.get<Conversation>('conversation', conversationId);
    if (
      !conversation ||
      conversation.deletedAt ||
      conversation.closedAt ||
      !canAttachMod(conversation) ||
      conversation.modeBinding?.instanceId !== instanceId ||
      (conversation.pendingModeBinding && conversation.pendingModeBinding.binding?.instanceId !== instanceId)
    )
      throw new ModRunError('E_UNAVAILABLE');
    const view = this.modes.view(conversationId);
    if (!view.installed || !view.manifest) throw new ModRunError('E_UNAVAILABLE');
    if (!view.granted?.includes('reminder:set')) throw new ModRunError('E_PERMISSION');
    return view.manifest;
  }

  get(conversationId: string, request: unknown) {
    const parsed = bindingSchema.safeParse(request);
    if (!parsed.success) throw new ModRunError('E_INVALID');
    this.authorize(conversationId, parsed.data.instanceId);
    const record = this.store.get<ModReminderRecord>('mod-reminder', conversationId);
    return {
      reminder:
        record && !record.cleared && record.instanceId === parsed.data.instanceId
          ? { time: record.time, days: record.days, text: record.text }
          : null,
    };
  }

  set(conversationId: string, request: unknown) {
    const parsed = setSchema.safeParse(request);
    if (!parsed.success) throw new ModRunError('E_INVALID');
    this.store.transaction(() => {
      const { instanceId, reminder } = parsed.data;
      const manifest = this.authorize(conversationId, instanceId);
      const previous = this.store.get<ModReminderRecord>('mod-reminder', conversationId);
      if (!reminder) {
        if (previous) this.store.save('mod-reminder', conversationId, conversationId, { ...previous, cleared: true });
        return;
      }
      this.store.save('mod-reminder', conversationId, conversationId, {
        ...reminder,
        conversationId,
        instanceId,
        modId: manifest.id,
        title: manifest.title,
        ...(previous?.lastFiredOn ? { lastFiredOn: previous.lastFiredOn } : {}),
      } satisfies ModReminderRecord);
    });
    return {};
  }

  list(): ModReminderRecord[] {
    return this.store.list<ModReminderRecord>('mod-reminder', undefined, Number.MAX_SAFE_INTEGER).filter((record) => {
      if (record.cleared) return false;
      try {
        this.authorize(record.conversationId, record.instanceId);
        return true;
      } catch {
        return false;
      }
    });
  }

  claim(conversationId: string, request: unknown, now = new Date()) {
    const parsed = claimSchema.safeParse(request);
    if (!parsed.success) throw new ModRunError('E_INVALID');
    return this.store.transaction(() => {
      const { instanceId, date } = parsed.data;
      this.authorize(conversationId, instanceId);
      const record = this.store.get<ModReminderRecord>('mod-reminder', conversationId);
      if (
        !record ||
        record.cleared ||
        record.instanceId !== instanceId ||
        date !== reminderDate(now) ||
        !reminderDue(record, now)
      )
        return { reminder: null };
      const reminder = { ...record, lastFiredOn: date };
      this.store.save('mod-reminder', conversationId, conversationId, reminder);
      return { reminder };
    });
  }

  remove(conversationId: string) {
    this.store.db.prepare("DELETE FROM workspace_records WHERE kind='mod-reminder' AND owner=?").run(conversationId);
  }

  /** Carry the schedule into an update of the same Mod only while it still declares the permission. */
  rebind(conversationId: string, binding: ModeBinding | null) {
    const record = this.store.get<ModReminderRecord>('mod-reminder', conversationId);
    if (!record) return;
    if (!binding || binding.modeId !== record.modId || !this.modes.granted(binding).includes('reminder:set')) {
      this.remove(conversationId);
      return;
    }
    const manifest = this.modes.export(binding.modeId, binding.version);
    this.store.save('mod-reminder', conversationId, conversationId, {
      ...record,
      instanceId: binding.instanceId,
      title: manifest.title,
    });
  }
}
