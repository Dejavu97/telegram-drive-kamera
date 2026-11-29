import { TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions/index.js';
import { unsealSession } from './telegram.mjs';

const apiId = Number(process.env.TELEGRAM_API_ID);
const apiHash = process.env.TELEGRAM_API_HASH?.trim();
const sessionKey = process.env.TELEGRAM_SESSION_KEY;
const encryptedSession = process.env.TELEGRAM_SESSION;

if (!Number.isSafeInteger(apiId) || apiId < 1 || !apiHash || !sessionKey || !encryptedSession) {
  throw new Error('Set TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_SESSION_KEY, and TELEGRAM_SESSION in the local .env file.');
}

const session = unsealSession(encryptedSession, sessionKey);
const client = new TelegramClient(new StringSession(session), apiId, apiHash, { connectionRetries: 3 });

try {
  await client.connect();
  if (!await client.checkAuthorization()) throw new Error('Telegram session is not authorized. Run npm run setup:telegram first.');

  const dialogs = await client.getDialogs({ limit: 100 });
  const channels = await Promise.all(dialogs
    .filter((dialog) => dialog.isChannel && !dialog.isGroup && dialog.entity)
    .map(async (dialog) => ({ title: dialog.title || 'Untitled channel', id: await client.getPeerId(dialog.entity) })));

  if (!channels.length) {
    console.log('No broadcast channels found in the latest 100 Telegram conversations. Create the private storage channel, open it once, then run this command again.');
  } else {
    console.log('Broadcast channel IDs (use the private storage channel ID as TELEGRAM_STORAGE_CHAT_ID):');
    console.log(JSON.stringify(channels, null, 2));
  }
} finally {
  await client.disconnect().catch(() => {});
}
