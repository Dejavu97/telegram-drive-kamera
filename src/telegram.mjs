import { createHash, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { FileUploader } from '../node_modules/teleproto/client/files/FileUploader.js';
import { choosePartSize } from '../node_modules/teleproto/client/files/PartsManager.js';
import { WebSocketTransport } from '../node_modules/teleproto/network/transport/WebSocketTransport.js';
import { Buffer } from 'node:buffer';

const secretKey = (value) => createHash('sha256').update(value).digest();

async function uploadBlobInParts(client, file, name) {
  const size = file.size;
  const partSize = choosePartSize(size, client._files.maxPartSize);
  const maxParts = await client._files.maxUploadParts();
  if (Math.ceil(size / partSize) > maxParts) throw new Error('Photo exceeds Telegram upload part limits.');
  const fileId = bigInt((randomBytes(8).readBigUInt64BE() & ((1n << 63n) - 1n)).toString());
  const uploader = new FileUploader(client._files, {
    fileId,
    size,
    partSize,
    dcId: client.session.dcId,
    maxInflight: 1,
    read: async (offset, length) => Buffer.from(await file.slice(offset, offset + length).arrayBuffer()),
  });
  await uploader.run();
  if (uploader.isBig) return new Api.InputFileBig({ id: fileId, parts: uploader.partCount, name });

  const checksum = createHash('md5');
  for (let offset = 0; offset < size; offset += partSize) {
    checksum.update(Buffer.from(await file.slice(offset, Math.min(offset + partSize, size)).arrayBuffer()));
  }
  return new Api.InputFile({ id: fileId, parts: uploader.partCount, name, md5Checksum: checksum.digest('hex') });
}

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
    const session = unsealSession(this.config.encryptedSession, this.config.sessionKey);
    const transport = this.config.transport === 'websocket' ? new WebSocketTransport() : undefined;
    this.client = new TelegramClient(new StringSession(session), this.config.apiId, this.config.apiHash,
      { connectionRetries: 3, ...(transport ? { transport } : {}) });
    await this.client.connect();
    if (!await this.client.checkAuthorization()) throw new Error('Telegram MTProto session is not authorized.');
    return this.client;
  }

  async upload({ bytes, file, name, mimeType, eventId, photoId }) {
    const client = await this.connect();
    const { Api } = await import('teleproto');
    const uploadSource = file ?? bytes;
    if (file && !Object.hasOwn(file, 'name')) {
      Object.defineProperty(file, 'name', { value: name, configurable: true });
    }
    const uploaded = file ? await uploadBlobInParts(client, file, name) : await client.uploadFile({ file: uploadSource, workers: 1, fileName: name });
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

  async downloadChunks(messageId) {
    const client = await this.connect();
    const message = await client.getMessages(this.config.storageChatId, { ids: Number(messageId) });
    if (!message?.media) throw new Error('Stored Telegram media is unavailable.');
    return client.iterDownload(message, { requestSize: 512 * 1024 });
  }

  async delete(messageId) {
    const client = await this.connect();
    await client.deleteMessages(this.config.storageChatId, [Number(messageId)], { revoke: true });
  }

  async disconnect() {
    if (!this.client) return;
    await this.client.disconnect();
    this.client = null;
  }
}

