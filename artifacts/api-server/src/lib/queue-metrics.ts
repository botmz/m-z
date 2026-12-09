const metricNames = [
  "receivedMessages",
  "queuedDeliveries",
  "translatedMessages",
  "translationFailures",
  "translationHeld",
  "translationFallbacks",
  "sentDeliveries",
  "retryingDeliveries",
  "failedDeliveries",
] as const;
type MetricName = typeof metricNames[number];
type Snapshot = Record<MetricName, number>;

let counts: Snapshot = {
  receivedMessages: 0,
  queuedDeliveries: 0,
  translatedMessages: 0,
  translationFailures: 0,
  translationHeld: 0,
  translationFallbacks: 0,
  sentDeliveries: 0,
  retryingDeliveries: 0,
  failedDeliveries: 0,
};

export function recordQueueMetric(name: MetricName, count = 1) {
  if (Number.isFinite(count) && count > 0) counts[name] += Math.floor(count);
}

export function takeQueueMetricSnapshot(): Snapshot {
  const snapshot = counts;
  counts = {
    receivedMessages: 0,
    queuedDeliveries: 0,
    translatedMessages: 0,
    translationFailures: 0,
    translationHeld: 0,
    translationFallbacks: 0,
    sentDeliveries: 0,
    retryingDeliveries: 0,
    failedDeliveries: 0,
  };
  return snapshot;
}
