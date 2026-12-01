/** murmur2, the same hash the Java client's default partitioner uses, so keys land identically. */
export function murmur2(data: Buffer): number {
  const seed = 0x9747b28c, m = 0x5bd1e995, r = 24;
  let len = data.length, h = seed ^ len, i = 0;
  while (len >= 4) {
    let k = (data[i]! & 0xff) | ((data[i + 1]! & 0xff) << 8) | ((data[i + 2]! & 0xff) << 16) | ((data[i + 3]! & 0xff) << 24);
    k = Math.imul(k, m); k ^= k >>> r; k = Math.imul(k, m);
    h = Math.imul(h, m) ^ k;
    i += 4; len -= 4;
  }
  switch (len) {
    case 3: h ^= (data[i + 2]! & 0xff) << 16; // falls through
    case 2: h ^= (data[i + 1]! & 0xff) << 8;  // falls through
    case 1: h ^= data[i]! & 0xff; h = Math.imul(h, m);
  }
  h ^= h >>> 13; h = Math.imul(h, m); h ^= h >>> 15;
  return h;
}

export const partitionFor = (key: string, partitions: number): number =>
  (murmur2(Buffer.from(key)) & 0x7fffffff) % partitions;
