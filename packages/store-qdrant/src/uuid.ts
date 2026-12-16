// Fixed namespace for chunk ids. Changing it would orphan every stored point.
const NAMESPACE = Uint8Array.from([
  0x6f, 0x1d, 0x2b, 0x0e, 0x3c, 0x57, 0x4a, 0x9b, 0x8e, 0x21, 0x5d, 0x70, 0xc4, 0x9f, 0x13, 0xa6,
]);

/** Deterministic UUID v5 (Web Crypto, so it runs outside Node too). */
export async function uuidV5(name: string): Promise<string> {
  const data = new TextEncoder().encode(name);
  const input = new Uint8Array(NAMESPACE.length + data.length);
  input.set(NAMESPACE);
  input.set(data, NAMESPACE.length);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', input)).slice(0, 16);
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
