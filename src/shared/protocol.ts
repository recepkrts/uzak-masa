import { z } from 'zod';

export const MAX_MESSAGE_BYTES = 256 * 1024;
/** Tek seferde çevrimiçi durumu sorulabilecek cihaz sayısı */
export const MAX_PRESENCE_IDS = 10;

/** SHA-256(açık anahtar) değerinin ilk 80 biti, base32: ABCD-EFGH-JKLM-NPQR */
export const deviceIdSchema = z.string().regex(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);

export function normalizeDeviceId(input: string): string | null {
  const raw = input.toUpperCase().replace(/[\s-]/g, '');
  const id = raw.match(/.{1,4}/g)?.join('-') ?? '';
  return deviceIdSchema.safeParse(id).success ? id : null;
}

const base64 = z.string().max(1024).regex(/^[A-Za-z0-9+/]+={0,2}$/);

export const iceServerSchema = z.object({
  urls: z.array(z.string().max(300)).max(8),
  username: z.string().max(200).optional(),
  credential: z.string().max(200).optional(),
});
export type IceServer = z.infer<typeof iceServerSchema>;

/** İki cihaz arasında taşınan imzalı zarf. Sunucu içeriğini değiştiremez. */
export const envelopeSchema = z.object({
  body: z.string().max(200_000),
  publicKey: base64,
  signature: base64,
});
export type Envelope = z.infer<typeof envelopeSchema>;

// ---- İstemci -> sunucu ----
export const clientMessageSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('auth'), publicKey: base64, signature: base64 }),
  z.object({ t: z.literal('ice') }),
  z.object({ t: z.literal('presence'), ids: z.array(deviceIdSchema).min(1).max(MAX_PRESENCE_IDS) }),
  z.object({ t: z.literal('relay'), to: deviceIdSchema, payload: envelopeSchema }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

// ---- Sunucu -> istemci ----
export const serverMessageSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('challenge'), nonce: base64 }),
  // presence: sunucu çevrimiçi sorgusunu destekliyor. Eski sunucu bilmediği mesajda
  // bağlantıyı kapattığı için istemci bunu görmeden sormaz.
  z.object({ t: z.literal('ready'), deviceId: deviceIdSchema, presence: z.boolean().optional() }),
  z.object({ t: z.literal('presence'), online: z.array(deviceIdSchema).max(MAX_PRESENCE_IDS) }),
  z.object({ t: z.literal('ice'), iceServers: z.array(iceServerSchema).max(8) }),
  z.object({ t: z.literal('relay'), from: deviceIdSchema, payload: envelopeSchema }),
  z.object({ t: z.literal('unreachable'), to: deviceIdSchema }),
]);
export type ServerMessage = z.infer<typeof serverMessageSchema>;

// ---- Cihaz -> cihaz (zarfın içi) ----
const head = { sessionId: z.uuid(), from: deviceIdSchema, to: deviceIdSchema };
const sdp = z.string().min(1).max(150_000);

export const platformSchema = z.enum(['darwin', 'win32', 'linux']);
export type Platform = z.infer<typeof platformSchema>;

export const candidateSchema = z.object({
  candidate: z.string().max(2000),
  sdpMid: z.string().max(64).nullable().optional(),
  sdpMLineIndex: z.number().int().min(0).max(64).nullable().optional(),
  usernameFragment: z.string().max(300).nullable().optional(),
});
export type Candidate = z.infer<typeof candidateSchema>;

export const rejectReasonSchema = z.enum(['denied', 'busy', 'timeout', 'capture-failed']);
export type RejectReason = z.infer<typeof rejectReasonSchema>;

export const peerMessageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('request'), ...head, name: z.string().trim().min(1).max(60) }),
  z.object({ kind: z.literal('reject'), ...head, reason: rejectReasonSchema }),
  z.object({
    kind: z.literal('offer'), ...head, sdp,
    control: z.boolean(), name: z.string().max(60), platform: platformSchema,
  }),
  // offerHash, yanıtı tam olarak bu teklife bağlar; eski yanıtlar tekrar kullanılamaz.
  z.object({ kind: z.literal('answer'), ...head, sdp, offerHash: base64 }),
  z.object({ kind: z.literal('candidate'), ...head, candidate: candidateSchema }),
  z.object({ kind: z.literal('bye'), ...head }),
]);
export type PeerMessage = z.infer<typeof peerMessageSchema>;

// ---- Veri kanalından gelen fare/klavye olayları ----
const unit = z.number().min(0).max(1);
const button = z.union([z.literal(0), z.literal(1), z.literal(2)]);
const delta = z.number().min(-5000).max(5000);

export const inputEventSchema = z.discriminatedUnion('k', [
  z.object({ k: z.literal('move'), x: unit, y: unit }),
  z.object({
    k: z.literal('button'), button, down: z.boolean(), x: unit, y: unit,
    clicks: z.number().int().min(1).max(3),
  }),
  z.object({ k: z.literal('wheel'), dx: delta, dy: delta }),
  z.object({ k: z.literal('key'), code: z.string().max(32), down: z.boolean() }),
  z.object({ k: z.literal('release') }),
]);
export type InputEvent = z.infer<typeof inputEventSchema>;
