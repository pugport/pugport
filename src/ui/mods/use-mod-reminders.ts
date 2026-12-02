import { useEffect, useRef } from 'react';
import { reminderDate, reminderDue, type ModReminderRecord } from '../../shared/mod-reminders';
import type { Settings } from '../../shared/types';

type Api = <T>(path: string, body?: unknown, method?: string) => Promise<T>;

export function useModReminders(
  api: Api,
  settings: Pick<Settings, 'notifyOnFinish' | 'notifySound'> | undefined,
  open: (conversationId: string) => void,
) {
  const latest = useRef({ settings, open });
  latest.current = { settings, open };
  const enabled = !!settings && settings.notifyOnFinish !== 'never';
  useEffect(() => {
    if (!enabled || typeof Notification === 'undefined') return;
    let active = true;
    let checking = false;
    const allowed = () =>
      active && latest.current.settings?.notifyOnFinish !== 'never' && Notification.permission !== 'denied';
    const check = async () => {
      if (checking || !allowed()) return;
      checking = true;
      try {
        const { reminders } = await api<{ reminders: ModReminderRecord[] }>('/api/mod-reminders');
        for (const reminder of reminders) {
          if (!allowed()) break;
          const now = new Date();
          if (!reminderDue(reminder, now)) continue;
          try {
            const result = await api<{ reminder: ModReminderRecord | null }>(
              `/api/conversations/${encodeURIComponent(reminder.conversationId)}/mod-reminder/claim`,
              { instanceId: reminder.instanceId, date: reminderDate(now) },
            );
            if (!result.reminder || !allowed()) continue;
            const claimed = result.reminder;
            const notice = new Notification(claimed.title, {
              body: claimed.text,
              tag: 'mod-reminder:' + claimed.conversationId,
              silent: latest.current.settings?.notifySound === false,
            });
            notice.onclick = () => {
              window.focus();
              latest.current.open(claimed.conversationId);
            };
          } catch {
            // A removed or replaced Mod must not stop other chats' reminders.
          }
        }
      } catch {
        // Retry when the local backend is available again.
      } finally {
        checking = false;
      }
    };
    void check();
    const timer = setInterval(() => void check(), 60_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [api, enabled]);
}
