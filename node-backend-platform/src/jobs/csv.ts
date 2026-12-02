import { Transform, type TransformCallback } from 'node:stream';

/**
 * Splits a byte stream into lines. A chunk from disk can end in the MIDDLE of a
 * line, so the incomplete tail is kept and glued to the start of the next chunk.
 * Forgetting this is the classic bug in hand-written stream parsers.
 */
export class LineSplitter extends Transform {
  private tail = '';

  constructor() {
    super({ readableObjectMode: true });
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback): void {
    const lines = (this.tail + chunk.toString('utf8')).split('\n');
    this.tail = lines.pop() ?? '';
    for (const line of lines) if (line) this.push(line);
    done();
  }

  override _flush(done: TransformCallback): void {
    if (this.tail) this.push(this.tail);
    done();
  }
}

export type TransactionRow = { id: number; accountId: string; counterparty: string; amountCents: number; currency: string; bookedAt: string };

export const CSV_HEADER = 'id,account_id,counterparty,amount_cents,currency,booked_at';

/** Returns the parsed row, or a reason why the line is invalid. */
export function parseLine(line: string): TransactionRow | string {
  const f = line.split(',');
  if (f.length !== 6) return `expected 6 fields, got ${f.length}`;
  const [id, accountId, counterparty, amount, currency, bookedAt] = f as [string, string, string, string, string, string];
  if (!/^\d+$/.test(id)) return 'id is not a positive integer';
  if (!/^-?\d+$/.test(amount)) return 'amount is not an integer';
  if (!/^[A-Z]{3}$/.test(currency)) return 'bad currency';
  if (Number.isNaN(Date.parse(bookedAt))) return 'bad date';
  return { id: Number(id), accountId, counterparty, amountCents: Number(amount), currency, bookedAt };
}
