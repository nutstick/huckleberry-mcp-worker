/** Opaque IDs must never be interpreted as URL paths, queries or fragments. */
export function isSafeDocumentId(value: string): boolean {
  return typeof value === 'string' && value.length > 0 &&
    new TextEncoder().encode(value).length <= 1500 &&
    value !== '.' && value !== '..' &&
    !/[\/\\?#%\u0000-\u0020\u007f]/u.test(value);
}

export function parseRecordId(value: string): {documentId: string; entryKey?: string} {
  if (typeof value !== 'string') throw new Error('Invalid record ID');
  const parts = value.split('#');
  if (parts.length > 2 || !parts.every(isSafeDocumentId)) throw new Error('Invalid record ID');
  return {documentId:parts[0],entryKey:parts[1]};
}

export function isSafeRecordId(value: string): boolean {
  try { parseRecordId(value); return true; } catch { return false; }
}

export function recordPath(collection: string, childId: string, subcollection: string, documentId: string): string {
  const parts = [collection,childId,subcollection,documentId];
  if (!parts.every(isSafeDocumentId)) throw new Error('Invalid record path');
  // Validate before encoding: URL implementations normalize even encoded dot segments.
  return parts.map(encodeURIComponent).join('/');
}
