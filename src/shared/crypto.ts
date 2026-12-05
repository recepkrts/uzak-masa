import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify,
} from 'node:crypto';
import {
  envelopeSchema, peerMessageSchema, type Envelope, type PeerMessage,
} from './protocol.ts';

const AUTH_CONTEXT = 'uzak-masa/auth/v1\n';
const PEER_CONTEXT = 'uzak-masa/peer/v1\n';

export interface Identity {
  deviceId: string;
  publicKey: string;
  privateKey: string;
}

function base32(bytes: Buffer): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const byte of bytes) bits += byte.toString(2).padStart(8, '0');
  return (bits.match(/.{5}/g) ?? []).map((b) => alphabet[parseInt(b, 2)]).join('');
}

export function deviceIdFromPublicKey(publicKey: string): string {
  const digest = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest();
  return base32(digest.subarray(0, 10)).match(/.{4}/g)!.join('-');
}

export function createIdentity(): Identity {
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  return { deviceId: deviceIdFromPublicKey(publicKey), publicKey, privateKey };
}

function signText(identity: Identity, text: string): string {
  const key = createPrivateKey({
    key: Buffer.from(identity.privateKey, 'base64'), type: 'pkcs8', format: 'der',
  });
  return sign(null, Buffer.from(text), key).toString('base64');
}

function verifyText(publicKey: string, text: string, signature: string): boolean {
  try {
    const der = Buffer.from(publicKey, 'base64');
    const key = createPublicKey({ key: der, type: 'spki', format: 'der' });
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return verify(null, Buffer.from(text), key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

export const signChallenge = (identity: Identity, nonce: string) =>
  signText(identity, AUTH_CONTEXT + nonce);

export const verifyChallenge = (publicKey: string, nonce: string, signature: string) =>
  verifyText(publicKey, AUTH_CONTEXT + nonce, signature);

export function sealMessage(identity: Identity, message: PeerMessage): Envelope {
  const body = JSON.stringify(message);
  return { body, publicKey: identity.publicKey, signature: signText(identity, PEER_CONTEXT + body) };
}

/** İmzayı, gönderen kimliğini ve alıcıyı doğrular. Geçersizse null döner. */
export function openMessage(input: unknown, self: string, relayFrom: string): PeerMessage | null {
  const envelope = envelopeSchema.safeParse(input);
  if (!envelope.success) return null;
  const { body, publicKey, signature } = envelope.data;
  if (deviceIdFromPublicKey(publicKey) !== relayFrom) return null;
  if (!verifyText(publicKey, PEER_CONTEXT + body, signature)) return null;
  try {
    const message = peerMessageSchema.parse(JSON.parse(body));
    return message.from === relayFrom && message.to === self ? message : null;
  } catch {
    return null;
  }
}

export const hashText = (text: string) => createHash('sha256').update(text).digest('base64');
