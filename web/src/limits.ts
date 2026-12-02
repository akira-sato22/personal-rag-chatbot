export const LIMITS = {
  maxBodyBytes: 16 * 1024,
  maxUploadRequestBytes: 4 * 1024,
  maxMessageChars: 4000,
  firstEventTimeoutMs: 45_000,
  keepaliveMs: 15_000,
  conflictAttempts: 3,
  conflictBackoffMs: 200,
} as const;
