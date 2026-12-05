import { z } from 'zod';
import { MAX_PRESENCE_IDS, deviceIdSchema } from '../shared/protocol.ts';

export const MAX_RECENT = MAX_PRESENCE_IDS;
export const recentLabelSchema = z.string().trim().max(60);

export const recentDeviceSchema = z.object({
  id: deviceIdSchema,
  /** Karşı cihazın kendini tanıttığı ad; her bağlantıda güncellenir. */
  name: z.string().max(60),
  /** Kullanıcının verdiği ad. Boşsa `name` gösterilir. */
  label: recentLabelSchema,
  lastAt: z.number().int().nonnegative(),
});
export type RecentDevice = z.infer<typeof recentDeviceSchema>;

/** Cihazı en üste alır. Kullanıcının verdiği ad korunur, sınırı aşan en eski kayıt silinir. */
export function rememberDevice(
  list: readonly RecentDevice[], device: { id: string; name: string }, now: number,
): RecentDevice[] {
  const label = list.find((d) => d.id === device.id)?.label ?? '';
  const entry = { id: device.id, name: device.name.trim(), label, lastAt: now };
  return [entry, ...list.filter((d) => d.id !== device.id)].slice(0, MAX_RECENT);
}

export function renameDevice(list: readonly RecentDevice[], id: string, label: string): RecentDevice[] {
  return list.map((d) => (d.id === id ? { ...d, label } : d));
}
