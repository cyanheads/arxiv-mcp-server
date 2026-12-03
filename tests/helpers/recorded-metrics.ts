/**
 * @fileoverview A recording OpenTelemetry `MeterProvider` for tests. Registered
 * globally, it receives what every counter from the framework's `createCounter`
 * records, since such a counter binds to the global provider on each `add`, so
 * a test reads back each counter's adds by name through the real instrument path.
 * @module tests/helpers/recorded-metrics
 */

import { type Attributes, createNoopMeter, type Meter, metrics } from '@opentelemetry/api';

/** One `add` on a counter: the value and the attributes it carried. */
export interface RecordedAdd {
  attributes: Attributes | undefined;
  value: number;
}

/** Reads back what counters recorded while the provider is registered. */
export interface RecordedMetrics {
  /** Every `add` recorded on the counter named `name`, in order. */
  adds(name: string): RecordedAdd[];
  /** Forget every recorded `add`. */
  clear(): void;
  /** Unregister the provider; counters fall back to the API's no-op. */
  restore(): void;
}

/**
 * Register a provider whose counters record their adds, replacing whatever
 * provider is registered. Other instruments are the API's no-ops.
 */
export function recordMetrics(): RecordedMetrics {
  const recorded = new Map<string, RecordedAdd[]>();
  const meter: Meter = Object.assign(Object.create(createNoopMeter()) as Meter, {
    createCounter: (name: string) => ({
      add: (value: number, attributes?: Attributes) => {
        recorded.set(name, [...(recorded.get(name) ?? []), { value, attributes }]);
      },
    }),
  });
  metrics.disable();
  metrics.setGlobalMeterProvider({ getMeter: () => meter });
  return {
    adds: (name) => recorded.get(name) ?? [],
    clear: () => recorded.clear(),
    restore: () => metrics.disable(),
  };
}
