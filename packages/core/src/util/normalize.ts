// Text normalisation applied to every parsed section before chunking.

// Control characters except \t (09), \n (0A) and \r (0D).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function normalizeText(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS, '')
    .replace(/\u00A0/g, ' ')
    .replace(/[ \t]+$/gm, '') // trailing spaces per line
    .replace(/[ \t]{2,}/g, ' ') // collapse runs of spaces (keeps leading indentation of 1)
    .replace(/\n{3,}/g, '\n\n') // at most one blank line
    .trim();
}
