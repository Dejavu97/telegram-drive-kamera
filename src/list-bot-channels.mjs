const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
if (!token) throw new Error('Set TELEGRAM_BOT_TOKEN in the local .env file.');

const response = await fetch(`https://api.telegram.org/bot${token}/getUpdates`);
const payload = await response.json().catch(() => null);
if (!response.ok || !payload?.ok) throw new Error(`Telegram Bot API getUpdates failed (${response.status}).`);

const channels = new Map();
for (const update of payload.result ?? []) {
  const chat = update.channel_post?.chat ?? update.edited_channel_post?.chat;
  if (chat?.type === 'channel') channels.set(String(chat.id), { title: chat.title, id: String(chat.id) });
}

if (!channels.size) {
  console.log('No channel post found. Add the bot as a channel admin, publish a temporary post, then run this command again.');
} else {
  console.log('Channel IDs visible to this bot:');
  console.log(JSON.stringify([...channels.values()], null, 2));
}
