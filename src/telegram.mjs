import { createHash, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

const secretKey = (value) => createHash('sha256').update(value).digest();

export function sealSession(session, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretKey(key), iv);
  const ciphertext = Buffer.concat([cipher.update(session, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

export function unsealSession(envelope, key) {
  const bytes = Buffer.from(envelope, 'base64url');
  if (bytes.length < 29) throw new Error('Invalid Telegram session envelope.');
  const decipher = createDecipheriv('aes-256-gcm', secretKey(key), bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
}

export class TelegramStorage {
  constructor(config) {
    this.config = config;
    this.client = null;
  }

  async connect() {
    if (!this.config) throw new Error('Telegram MTProto is not configured.');
    if (this.client) return this.client;
    const { TelegramClient } = await import('teleproto');
    const { StringSession } = await import('teleproto/sessions/index.js');
    const encryptedSession = process.env.TELEGRAM_SESSION;
    const session = encryptedSession ? unsealSession(encryptedSession, this.config.sessionKey) : '';
    this.client = new TelegramClient(new StringSession(session), this.config.apiId, this.config.apiHash,
      { connectionRetries: 3, useWSS: false });
    await this.client.connect();
    if (!await this.client.checkAuthorization()) throw new Error('Telegram MTProto session is not authorized.');
    return this.client;
  }

  async upload({ bytes, name, mimeType, eventId, photoId }) {
    const client = await this.connect();
    const { Api } = await import('teleproto');
    const uploaded = await client.uploadFile({ file: bytes, workers: 1, fileName: name });
    const result = await client.sendFile(this.config.storageChatId, {
      file: uploaded, forceDocument: true,
      caption: JSON.stringify({ v: 1, eventId, photoId, mimeType, name }),
      attributes: [new Api.DocumentAttributeFilename({ fileName: name })],
    });
    const message = Array.isArray(result) ? result.at(-1) : result;
    if (!message?.id) throw new Error('Telegram did not return a stored message ID.');
    return String(message.id);
  }

  async download(messageId) {
    const client = await this.connect();
    const message = await client.getMessages(this.config.storageChatId, { ids: Number(messageId) });
    if (!message?.media) throw new Error('Stored Telegram media is unavailable.');
    return Buffer.from(await client.downloadMedia(message, {}));
  }

  async delete(messageId) {
    const client = await this.connect();
    const { Api } = await import('teleproto');
    await client.deleteMessages(this.config.storageChatId, [Number(messageId)], { revoke: true });
    return Api;
  }
}

