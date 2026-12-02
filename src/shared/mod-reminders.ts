import { z } from 'zod';

export const modReminderSchema = z
  .object({
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    days: z
      .array(z.number().int().min(0).max(6))
      .min(1)
      .max(7)
      .refine((days) => new Set(days).size === days.length, 'Days must be unique')
      .default([0, 1, 2, 3, 4, 5, 6]),
    text: z.string().trim().min(1).max(200),
  })
  .strict();

export type ModReminder = z.infer<typeof modReminderSchema>;
export type ModReminderRecord = ModReminder & {
  conversationId: string;
  instanceId: string;
  modId: string;
  title: string;
  lastFiredOn?: string;
  cleared?: boolean;
};

export function reminderDate(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function reminderDue(reminder: ModReminder & { lastFiredOn?: string }, now: Date): boolean {
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  return reminder.days.includes(now.getDay()) && time >= reminder.time && reminder.lastFiredOn !== reminderDate(now);
}
