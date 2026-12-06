export function nodeTextKey(value: string) {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ').replace(/[。.!！?？]+$/u, '').trimEnd()
}
