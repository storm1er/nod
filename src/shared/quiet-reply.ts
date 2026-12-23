export const isQuietReply = (value: string) =>
  /^\s*`?NO_REPLY`?(?!@)(?:\b|$)/i.test(value) ||
  (value.trim().length <= 200 && /\bNO_REPLY\b(?!@)/i.test(value));
