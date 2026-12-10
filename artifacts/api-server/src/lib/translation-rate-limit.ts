const WINDOW_MS = 60_000;
const DEFAULT_REQUESTS_PER_MINUTE = 5;

export function createPerMinuteLimiter(
  limit: number,
  now: () => number = Date.now,
) {
  const requests: number[] = [];

  return {
    tryAcquire(): boolean {
      const cutoff = now() - WINDOW_MS;
      while (requests.length && requests[0]! <= cutoff) requests.shift();
      if (requests.length >= limit) return false;
      requests.push(now());
      return true;
    },
    getUsage(): number {
      const cutoff = now() - WINDOW_MS;
      while (requests.length && requests[0]! <= cutoff) requests.shift();
      return requests.length;
    },
  };
}

export function translationRequestsPerMinute(): number {
  const configured = Number(process.env.TRANSLATION_REQUESTS_PER_MINUTE);
  if (!Number.isInteger(configured) || configured < 1 || configured > 60) {
    return DEFAULT_REQUESTS_PER_MINUTE;
  }
  return configured;
}

const configuredLimit = translationRequestsPerMinute();
const geminiTranslationLimiters: ReturnType<typeof createPerMinuteLimiter>[] = [];

export function geminiTranslationLimiterForKey(keyIndex: number) {
  while (geminiTranslationLimiters.length <= keyIndex) {
    geminiTranslationLimiters.push(createPerMinuteLimiter(configuredLimit));
  }
  return geminiTranslationLimiters[keyIndex]!;
}

export const geminiTranslationLimiter = geminiTranslationLimiterForKey(0);
export const myMemoryTranslationLimiter = createPerMinuteLimiter(configuredLimit);
