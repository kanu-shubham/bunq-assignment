import { badRequest } from './errors.ts';

/**
 * KEYSET (cursor) pagination. "OFFSET 100000" makes the database read and throw away
 * 100,000 rows: page 1 is fast, page 5,000 is slow. A cursor ("rows after id X")
 * uses the index to jump straight there: every page is equally fast, and rows
 * inserted meanwhile do not shift pages. The cursor is opaque to clients.
 */
export function encodeCursor(value: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function decodeCursor<T>(cursor: string): T {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as T;
  } catch {
    throw badRequest('Invalid cursor');
  }
}
