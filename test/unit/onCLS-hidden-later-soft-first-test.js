import {it} from 'node:test';
import assert from 'node:assert/strict';

it('reports soft CLS when an invalid hard FCP arrives after the soft entry', async () => {
  const observers = [];
  const listeners = new Map();
  globalThis.document = {visibilityState: 'hidden', prerendering: false};
  globalThis.addEventListener = (type, callback) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(callback);
  };
  globalThis.removeEventListener = (type, callback) =>
    listeners.get(type)?.delete(callback);
  globalThis.performance = {
    now: () => 5000,
    getEntriesByType: (type) => {
      if (type === 'navigation')
        return [
          {
            type: 'navigate',
            activationStart: 0,
            navigationId: 1,
            name: 'https://example.test/',
          },
        ];
      if (type === 'visibility-state')
        return [
          {name: 'visible', startTime: 0},
          {name: 'hidden', startTime: 10},
        ];
      return [];
    },
  };
  globalThis.PerformanceSoftNavigation = class {
    getLargestInteractionContentfulPaint() {}
  };
  globalThis.PerformanceObserver = class {
    static supportedEntryTypes = ['paint', 'layout-shift', 'soft-navigation'];
    constructor(callback) {
      this.callback = callback;
      this.types = new Set();
      observers.push(this);
    }
    observe({type}) {
      this.types.add(type);
    }
    takeRecords() {
      return [];
    }
    disconnect() {
      this.types.clear();
    }
  };
  const emit = async (...entries) => {
    for (const observer of [...observers]) {
      const matched = entries.filter((entry) =>
        observer.types.has(entry.entryType),
      );
      if (matched.length) observer.callback({getEntries: () => matched});
    }
    await Promise.resolve();
  };
  const soft = {
    entryType: 'soft-navigation',
    startTime: 100,
    duration: 0,
    presentationTime: 110,
    navigationId: 2,
    interactionId: 10,
    name: 'https://example.test/one',
  };
  const shift = {
    entryType: 'layout-shift',
    startTime: 200,
    duration: 0,
    value: 0.15,
    hadRecentInput: false,
  };
  const next = {
    ...soft,
    startTime: 1000,
    presentationTime: 1010,
    navigationId: 3,
    interactionId: 11,
    name: 'https://example.test/two',
  };
  const {onCLS} = await import('../../dist/modules/onCLS.js');
  const reports = [];
  onCLS((metric) => reports.push(structuredClone(metric)), {
    reportSoftNavs: true,
  });
  document.visibilityState = 'visible';
  await emit(soft);
  assert.equal(reports.length, 0);
  await emit({
    entryType: 'paint',
    name: 'first-contentful-paint',
    startTime: 20,
    duration: 0,
  });
  // Simulate the buffered entries delivered to the newly registered CLS observer.
  await emit({...shift, startTime: 50, value: 0.8}, shift);
  await emit(soft);
  await emit(next);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].navigationType, 'soft-navigation');
  assert.equal(reports[0].navigationId, 2);
  assert.equal(reports[0].value, 0.15);
});
