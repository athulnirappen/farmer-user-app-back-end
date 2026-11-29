import { logger } from '../../config/logger.js';
import { prisma } from '../../prisma/client.js';

// Expo's push service forwards each message to Firebase (Android) or Apple (iOS)
const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
// Expo accepts at most 100 messages per request
const BATCH_SIZE = 100;

export type PushMessage = {
  title: string;
  body: string;
  // Read by the app when the notification is tapped
  data?: Record<string, string>;
};

type ExpoTicket = { status: 'ok' | 'error'; details?: { error?: string } };

export const EXPO_PUSH_TOKEN = /^Expo(nent)?PushToken\[[^\]]+\]$/;

const send = async (tokens: string[], message: PushMessage) => {
  const stale: string[] = [];

  for (let start = 0; start < tokens.length; start += BATCH_SIZE) {
    const batch = tokens.slice(start, start + BATCH_SIZE);
    const response = await fetch(EXPO_PUSH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(
        batch.map((to) => ({
          to,
          title: message.title,
          body: message.body,
          data: message.data,
          sound: 'default',
          priority: 'high',
          channelId: 'orders',
        }))
      ),
    });

    if (!response.ok) {
      throw new Error(`Expo push failed with ${response.status}`);
    }

    // Tickets come back in the same order as the messages
    const { data } = (await response.json()) as { data: ExpoTicket[] };
    data.forEach((ticket, index) => {
      if (ticket.details?.error === 'DeviceNotRegistered') stale.push(batch[index]!);
    });
  }

  // The app was uninstalled or signed out without telling us; stop sending to it
  if (stale.length > 0) {
    await prisma.pushToken.deleteMany({ where: { token: { in: stale } } });
  }
};

/**
 * Notifies every phone the given people are signed in on.
 * Never throws: a notification that fails to go out must not undo what triggered it.
 */
export const notifyUsers = async (userIds: string[], message: PushMessage) => {
  try {
    const rows = await prisma.pushToken.findMany({
      where: { userId: { in: [...new Set(userIds)] } },
      select: { token: true },
    });
    if (rows.length === 0) return;
    await send(
      rows.map(({ token }) => token),
      message
    );
  } catch (error) {
    logger.warn({ err: error }, 'Push notification not sent');
  }
};

// For actions that should not wait on Expo's response
export const notifyUsersInBackground = (userIds: string[], message: PushMessage) => {
  void notifyUsers(userIds, message);
};
