import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions/index.js';
import { sealSession } from './telegram.mjs';

const apiId = Number(process.env.TELEGRAM_API_ID);
const apiHash = process.env.TELEGRAM_API_HASH?.trim();
const encryptionKey = process.env.TELEGRAM_SESSION_KEY;
if (!Number.isSafeInteger(apiId) || apiId < 1 || !apiHash || apiHash.length < 16 || !encryptionKey || encryptionKey.length < 32) {
  throw new Error('Set TELEGRAM_API_ID, TELEGRAM_API_HASH, and a random TELEGRAM_SESSION_KEY (32+ chars) in the local shell.');
}

const prompt = createInterface({ input: stdin, output: stdout });
const client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 3 });
try {
  await client.start({
    phoneNumber: async () => prompt.question('Service account phone number (international format): '),
    phoneCode: async () => prompt.question('Telegram login code: '),
    password: async (hint) => prompt.question(`Telegram 2-step password${hint ? ` (${hint})` : ''}: `),
    acceptTermsOfService: async () => false,
  });
  const serialized = client.session.save();
  if (!serialized) throw new Error('Telegram returned an empty session.');
  console.log('\nStore this encrypted value as TELEGRAM_SESSION in the secret manager. Do not paste it into GitHub or chat.\n');
  console.log(sealSession(serialized, encryptionKey));
} finally {
  await client.disconnect().catch(() => {});
  prompt.close();
}

