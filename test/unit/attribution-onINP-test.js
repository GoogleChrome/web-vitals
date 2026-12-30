import {describe, it, before, beforeEach} from 'node:test';
import assert from 'node:assert';
import {cp, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

class PerformanceEventTiming {}
Object.defineProperty(PerformanceEventTiming.prototype, 'interactionId', {
  value: 0,
  writable: true,
});

const observers = [];

const stubGlobals = () => {
  observers.length = 0;
  globalThis.PerformanceEventTiming = PerformanceEventTiming;
  globalThis.PerformanceObserver = class {
    static supportedEntryTypes = [
      'event',
      'first-input',
      'long-animation-frame',
    ];
    constructor(cb) {
      this.cb = cb;
      this.types = [];
      observers.push(this);
    }
    observe(o) {
      this.types.push(o.type);
    }
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
  globalThis.performance = {
    now: () => 1300,
    interactionCount: 0,
    getEntriesByType: (t) =>
      t === 'navigation'
        ? [{entryType: 'navigation', type: 'navigate', activationStart: 0}]
        : [],
  };
  globalThis.document = {
    visibilityState: 'visible',
    prerendering: false,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(1300), 0);
  globalThis.requestIdleCallback = (cb) => setTimeout(() => cb({}), 0);
  globalThis.cancelIdleCallback = () => {};
};

const eventEntry = (props) =>
  Object.assign(Object.create(PerformanceEventTiming.prototype), {
    entryType: 'event',
    cancelable: true,
    target: null,
    ...props,
  });

const loafEntry = (props) => ({
  entryType: 'long-animation-frame',
  scripts: [],
  ...props,
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 50));

// Load a fresh module instance so singleton visibility listeners bind to the
// current test's stubbed addEventListener.
const loadIsolatedOnINP = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'web-vitals-attr-inp-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  await cp(new URL('../../dist/modules/', import.meta.url), dir, {
    recursive: true,
  });
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  const mod = await import(
    pathToFileURL(join(dir, 'attribution/onINP.js')).href
  );
  return mod.onINP;
};

describe('INP attribution subparts', () => {
  let onINP;

  before(async () => {
    stubGlobals();
    ({onINP} = await import('../../dist/modules/attribution/onINP.js'));
  });

  beforeEach(() => stubGlobals());

  it('never reports a negative inputDelay when a non-interaction event in the same frame started processing first', async () => {
    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    observers
      .find((o) => o.types.includes('event'))
      .cb({
        getEntries: () => [
          eventEntry({
            name: 'pointerover',
            startTime: 1000,
            duration: 208,
            processingStart: 1002,
            processingEnd: 1160,
            interactionId: 0,
          }),
          eventEntry({
            name: 'pointerdown',
            startTime: 1100,
            duration: 104,
            processingStart: 1160,
            processingEnd: 1175,
            interactionId: 4001,
          }),
        ],
      });

    await flush();

    const {attribution: a} = reports.at(-1);

    assert.strictEqual(a.inputDelay, 0);
    assert.strictEqual(a.processingDuration, 75);
    assert.strictEqual(a.presentationDelay, 29);
    assert.strictEqual(
      a.inputDelay + a.processingDuration + a.presentationDelay,
      reports.at(-1).value,
    );
  });

  it('uses the earliest processing start among the entries of a single interaction', async () => {
    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    observers
      .find((o) => o.types.includes('event'))
      .cb({
        getEntries: () => [
          eventEntry({
            name: 'pointerdown',
            startTime: 1090,
            duration: 110,
            processingStart: 1120,
            processingEnd: 1150,
            interactionId: 4001,
          }),
          eventEntry({
            name: 'pointerup',
            startTime: 1100,
            duration: 104,
            processingStart: 1160,
            processingEnd: 1175,
            interactionId: 4001,
          }),
        ],
      });

    await flush();

    const {attribution: a} = reports.at(-1);

    assert.strictEqual(a.inputDelay, 30);
    assert.strictEqual(a.processingDuration, 55);
    assert.strictEqual(a.presentationDelay, 25);
  });

  it('excludes non-rendering frames from style and layout totals', async () => {
    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    observers
      .find((o) => o.types.includes('long-animation-frame'))
      .cb({
        getEntries: () => [
          loafEntry({
            startTime: 1000,
            duration: 100,
            renderStart: 0,
            styleAndLayoutStart: 0,
            scripts: [
              {
                startTime: 1010,
                duration: 80,
                forcedStyleAndLayoutDuration: 10,
              },
            ],
          }),
          loafEntry({
            startTime: 1100,
            duration: 100,
            renderStart: 1170,
            styleAndLayoutStart: 1180,
          }),
        ],
      });
    observers
      .find((o) => o.types.includes('event'))
      .cb({
        getEntries: () => [
          eventEntry({
            name: 'pointerdown',
            startTime: 1000,
            duration: 216,
            processingStart: 1100,
            processingEnd: 1150,
            interactionId: 4001,
          }),
        ],
      });

    await flush();

    assert.strictEqual(reports.length, 1);
    const {attribution: a, value} = reports[0];
    assert.strictEqual(a.longAnimationFrameEntries.length, 2);
    assert.strictEqual(a.totalScriptDuration, 70);
    assert.strictEqual(a.totalStyleAndLayoutDuration, 30);
    assert.strictEqual(a.totalPaintDuration, 16);
    assert.strictEqual(a.totalUnattributedDuration, 100);
    assert.strictEqual(
      a.totalScriptDuration +
        a.totalStyleAndLayoutDuration +
        a.totalPaintDuration +
        a.totalUnattributedDuration,
      value,
    );
  });

  it('only counts style and layout time after the interaction started', async () => {
    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    observers
      .find((o) => o.types.includes('long-animation-frame'))
      .cb({
        getEntries: () => [
          // Still in style and layout when the interaction starts at 1000.
          loafEntry({
            startTime: 900,
            duration: 120,
            renderStart: 910,
            styleAndLayoutStart: 920,
          }),
          loafEntry({
            startTime: 1020,
            duration: 80,
            renderStart: 1070,
            styleAndLayoutStart: 1080,
            scripts: [
              {
                startTime: 1025,
                duration: 40,
                forcedStyleAndLayoutDuration: 0,
              },
            ],
          }),
        ],
      });
    observers
      .find((o) => o.types.includes('event'))
      .cb({
        getEntries: () => [
          eventEntry({
            name: 'pointerdown',
            startTime: 1000,
            duration: 104,
            processingStart: 1025,
            processingEnd: 1065,
            interactionId: 4001,
          }),
        ],
      });

    await flush();

    assert.strictEqual(reports.length, 1);
    const {attribution: a, value} = reports[0];
    assert.strictEqual(a.longAnimationFrameEntries.length, 2);
    assert.strictEqual(a.totalScriptDuration, 40);
    assert.strictEqual(a.totalStyleAndLayoutDuration, 40);
    assert.strictEqual(a.totalPaintDuration, 4);
    assert.strictEqual(a.totalUnattributedDuration, 20);
    assert.strictEqual(
      a.totalScriptDuration +
        a.totalStyleAndLayoutDuration +
        a.totalPaintDuration +
        a.totalUnattributedDuration,
      value,
    );
  });

  it('never reports a negative totalPaintDuration when the event duration rounds down', async () => {
    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    observers
      .find((o) => o.types.includes('long-animation-frame'))
      .cb({
        getEntries: () => [
          // Ends at 1098, after the rounded down `nextPaintTime` of 1096.
          loafEntry({
            startTime: 1005,
            duration: 93,
            renderStart: 1065,
            styleAndLayoutStart: 1070,
            scripts: [
              {
                startTime: 1010,
                duration: 50,
                forcedStyleAndLayoutDuration: 0,
              },
            ],
          }),
        ],
      });
    observers
      .find((o) => o.types.includes('event'))
      .cb({
        getEntries: () => [
          eventEntry({
            name: 'pointerdown',
            startTime: 1000,
            duration: 96,
            processingStart: 1010,
            processingEnd: 1060,
            interactionId: 4001,
          }),
        ],
      });

    await flush();

    assert.strictEqual(reports.length, 1);
    const {attribution: a, value} = reports[0];
    assert.strictEqual(a.totalScriptDuration, 50);
    assert.strictEqual(a.totalPaintDuration, 0);
    assert.strictEqual(
      a.totalScriptDuration +
        a.totalStyleAndLayoutDuration +
        a.totalPaintDuration +
        a.totalUnattributedDuration,
      value,
    );
  });

  for (const count of [10, 11, 12, 15]) {
    for (const runIdleFirst of [false, true]) {
      const timing = runIdleFirst ? 'after one idle callback' : 'before idle';
      it(`keeps both overlapping LoAFs from a batch of ${count} when events arrive ${timing}`, async () => {
        const idle = [];
        globalThis.requestIdleCallback = (cb) => idle.push(cb);
        const reports = [];
        onINP((metric) => reports.push(metric), {reportAllChanges: true});

        const loafObserver = observers.find((o) =>
          o.types.includes('long-animation-frame'),
        );
        const eventObserver = observers.find((o) => o.types.includes('event'));

        // The second, slower click uses a new queue after the first drains.
        for (const batch of [0, 1]) {
          const start = 1000 + batch * 1000;
          const frames = Array.from({length: count}, (_, i) =>
            loafEntry({startTime: start + i * 60, duration: 60}),
          );
          loafObserver.cb({getEntries: () => frames});
          await Promise.resolve();
          if (runIdleFirst) idle.shift()({});

          eventObserver.cb({
            getEntries: () => [
              eventEntry({
                name: 'click',
                startTime: start + 30,
                duration: 96 + batch * 16,
                processingStart: start + 60,
                processingEnd: start + 100,
                interactionId: 5001 + batch,
              }),
            ],
          });
          await Promise.resolve();
          while (idle.length) idle.shift()({});

          assert.deepStrictEqual(
            reports[batch].attribution.longAnimationFrameEntries,
            frames.slice(0, 2),
          );
        }
      });
    }
  }

  it('protects pending events when opts is omitted', async (t) => {
    const idle = [];
    const listeners = [];
    globalThis.requestIdleCallback = (cb) => idle.push(cb);
    globalThis.addEventListener = (type, cb, opts) => {
      listeners.push({type, cb, once: !!opts?.once});
    };
    globalThis.removeEventListener = (type, cb) => {
      const index = listeners.findIndex((l) => l.type === type && l.cb === cb);
      if (index >= 0) listeners.splice(index, 1);
    };

    const isolatedOnINP = await loadIsolatedOnINP(t);
    const reports1 = [];
    const reports2 = [];
    isolatedOnINP((metric) => reports1.push(metric));
    isolatedOnINP((metric) => reports2.push(metric));

    const loafObservers = observers.filter((o) =>
      o.types.includes('long-animation-frame'),
    );
    const eventObservers = observers.filter((o) => o.types.includes('event'));
    const frames = Array.from({length: 15}, (_, i) =>
      loafEntry({startTime: 1000 + i * 60, duration: 60}),
    );
    loafObservers[0].cb({getEntries: () => frames});
    loafObservers[1].cb({getEntries: () => frames});

    await Promise.resolve();
    // Run the first idle callback for both listeners before listener 1's event arrives.
    idle.shift()({});
    idle.shift()({});

    eventObservers[0].cb({
      getEntries: () => [
        eventEntry({
          name: 'click',
          startTime: 1030,
          duration: 96,
          processingStart: 1060,
          processingEnd: 1100,
          interactionId: 5001,
        }),
      ],
    });

    await Promise.resolve();
    while (idle.length) idle.shift()({});

    eventObservers[1].cb({
      getEntries: () => [
        eventEntry({
          name: 'click',
          startTime: 900,
          duration: 1500,
          processingStart: 950,
          processingEnd: 2400,
          interactionId: 5002,
        }),
      ],
    });

    await Promise.resolve();
    while (idle.length) idle.shift()({});

    document.visibilityState = 'hidden';
    for (const l of [...listeners]) {
      if (l.type === 'visibilitychange') l.cb({type: 'visibilitychange'});
    }

    assert.deepStrictEqual(
      reports1[0].attribution.longAnimationFrameEntries,
      frames.slice(0, 2),
    );
    assert.strictEqual(
      reports2[0].attribution.longAnimationFrameEntries.length,
      10,
    );
    assert.strictEqual(
      reports2[0].attribution.longAnimationFrameEntries[0].startTime,
      1300,
    );
  });

  it('isolates pending event queues when two listeners receive the same opts object', async () => {
    const idle = [];
    globalThis.requestIdleCallback = (cb) => idle.push(cb);
    const sharedOpts = {reportAllChanges: true};
    const reports1 = [];
    const reports2 = [];
    onINP((metric) => reports1.push(metric), sharedOpts);
    onINP((metric) => reports2.push(metric), sharedOpts);

    const loafObservers = observers.filter((o) =>
      o.types.includes('long-animation-frame'),
    );
    const eventObservers = observers.filter((o) => o.types.includes('event'));
    const frames = Array.from({length: 15}, (_, i) =>
      loafEntry({startTime: 1000 + i * 60, duration: 60}),
    );

    loafObservers[0].cb({getEntries: () => frames});
    eventObservers[0].cb({
      getEntries: () => [
        eventEntry({
          name: 'click',
          startTime: 1030,
          duration: 96,
          processingStart: 1060,
          processingEnd: 1100,
          interactionId: 5001,
        }),
      ],
    });
    loafObservers[1].cb({getEntries: () => frames});

    await Promise.resolve();
    while (idle.length) idle.shift()({});

    eventObservers[1].cb({
      getEntries: () => [
        eventEntry({
          name: 'click',
          startTime: 900,
          duration: 1500,
          processingStart: 950,
          processingEnd: 2400,
          interactionId: 5002,
        }),
      ],
    });

    await Promise.resolve();
    while (idle.length) idle.shift()({});

    assert.deepStrictEqual(
      reports1[0].attribution.longAnimationFrameEntries,
      frames.slice(0, 2),
    );
    assert.strictEqual(
      reports2[0].attribution.longAnimationFrameEntries.length,
      10,
    );
    assert.strictEqual(
      reports2[0].attribution.longAnimationFrameEntries[0].startTime,
      1300,
    );
  });

  it('skips soft-navigation entries in the pending queue while protecting adjacent events', async () => {
    const idle = [];
    globalThis.requestIdleCallback = (cb) => idle.push(cb);
    const originalTypes = globalThis.PerformanceObserver.supportedEntryTypes;
    globalThis.PerformanceObserver.supportedEntryTypes = [
      ...originalTypes,
      'soft-navigation',
    ];
    try {
      const reports = [];
      onINP((metric) => reports.push(metric), {
        reportAllChanges: true,
        reportSoftNavs: true,
      });

      const frames = Array.from({length: 15}, (_, i) =>
        loafEntry({startTime: 1000 + i * 60, duration: 60}),
      );
      observers
        .find((o) => o.types.includes('long-animation-frame'))
        .cb({getEntries: () => frames});

      await Promise.resolve();
      if (idle.length) idle.shift()({});

      observers
        .find((o) => o.types.includes('event'))
        .cb({
          getEntries: () => [
            eventEntry({
              name: 'click',
              startTime: 1030,
              duration: 96,
              processingStart: 1060,
              processingEnd: 1100,
              interactionId: 5001,
            }),
            {
              entryType: 'soft-navigation',
              name: 'https://example.com/next',
              startTime: 1200,
              duration: 0,
              navigationId: 2,
              interactionId: 2,
            },
            eventEntry({
              name: 'click',
              startTime: 1220,
              duration: 104,
              processingStart: 1240,
              processingEnd: 1280,
              interactionId: 5002,
            }),
          ],
        });

      await Promise.resolve();
      while (idle.length) idle.shift()({});

      assert.strictEqual(reports.length, 2);
      assert.deepStrictEqual(
        reports[0].attribution.longAnimationFrameEntries,
        frames.slice(0, 2),
      );
      assert.strictEqual(reports[1].navigationType, 'soft-navigation');
      assert.deepStrictEqual(
        reports[1].attribution.longAnimationFrameEntries.map(
          (f) => f.startTime,
        ),
        [1180, 1240],
      );
    } finally {
      globalThis.PerformanceObserver.supportedEntryTypes = originalTypes;
    }
  });

  it('keeps overlapping LoAFs when visibilitychange runs cleanup before draining pending events', async (t) => {
    const idle = [];
    const listeners = [];
    globalThis.requestIdleCallback = (cb) => idle.push(cb);
    globalThis.addEventListener = (type, cb, opts) => {
      listeners.push({type, cb, once: !!opts?.once});
    };
    globalThis.removeEventListener = (type, cb) => {
      const index = listeners.findIndex((l) => l.type === type && l.cb === cb);
      if (index >= 0) listeners.splice(index, 1);
    };

    const isolatedOnINP = await loadIsolatedOnINP(t);
    const reports = [];
    isolatedOnINP((metric) => reports.push(metric));

    const frames = Array.from({length: 15}, (_, i) =>
      loafEntry({startTime: 1000 + i * 60, duration: 60}),
    );
    observers
      .find((o) => o.types.includes('long-animation-frame'))
      .cb({getEntries: () => frames});
    observers
      .find((o) => o.types.includes('event'))
      .cb({
        getEntries: () => [
          eventEntry({
            name: 'click',
            startTime: 1030,
            duration: 96,
            processingStart: 1060,
            processingEnd: 1100,
            interactionId: 5001,
          }),
        ],
      });

    await Promise.resolve();
    document.visibilityState = 'hidden';
    // Reverse order runs idle cleanup's onHidden listener before event flush.
    for (const l of [...listeners].reverse()) {
      if (l.type === 'visibilitychange') l.cb({type: 'visibilitychange'});
    }

    assert.deepStrictEqual(
      reports[0].attribution.longAnimationFrameEntries,
      frames.slice(0, 2),
    );
  });

  it('keeps overlapping LoAFs when a hidden listener receives buffered entries across microtask checkpoints', async () => {
    document.visibilityState = 'hidden';
    const reports = [];
    onINP(
      (metric) =>
        reports.push([
          metric.value,
          metric.attribution.longAnimationFrameEntries.map((f) => f.startTime),
        ]),
      {reportAllChanges: true},
    );

    const frames = Array.from({length: 15}, (_, i) =>
      loafEntry({startTime: 1000 + i * 60, duration: 60}),
    );
    observers
      .find((o) => o.types.includes('long-animation-frame'))
      .cb({getEntries: () => frames});

    // Drain multiple microtasks between buffered observer callbacks.
    for (let i = 0; i < 5; i++) await Promise.resolve();

    observers
      .find((o) => o.types.includes('first-input'))
      .cb({
        getEntries: () => [
          eventEntry({
            entryType: 'first-input',
            name: 'click',
            startTime: 1030,
            duration: 96,
            processingStart: 1060,
            processingEnd: 1100,
            interactionId: 1,
          }),
          eventEntry({
            name: 'click',
            startTime: 1220,
            duration: 104,
            processingStart: 1250,
            processingEnd: 1290,
            interactionId: 2,
          }),
        ],
      });
    await Promise.resolve();

    assert.deepStrictEqual(reports, [[104, [1180, 1240]]]);
    await flush();
  });

  it('keeps winning LoAFs across multiple clicks and late pagehide flush after separated hidden delivery', async (t) => {
    const target = new EventTarget();
    globalThis.addEventListener = target.addEventListener.bind(target);
    globalThis.removeEventListener = target.removeEventListener.bind(target);

    const isolatedOnINP = await loadIsolatedOnINP(t);
    const reports = [];
    target.addEventListener(
      'visibilitychange',
      () => {
        if (document.visibilityState === 'hidden') {
          isolatedOnINP((metric) =>
            reports.push([
              metric.value,
              metric.attribution.longAnimationFrameEntries.map(
                (f) => f.startTime,
              ),
            ]),
          );
        }
      },
      {once: true},
    );

    document.visibilityState = 'hidden';
    target.dispatchEvent(new Event('visibilitychange'));

    const frames = Array.from({length: 26}, (_, i) =>
      loafEntry({startTime: 1000 + i * 60, duration: 60}),
    );
    observers
      .find((o) => o.types.includes('long-animation-frame'))
      .cb({getEntries: () => frames});

    for (let i = 0; i < 5; i++) await Promise.resolve();

    const clicks = Array.from({length: 6}, (_, i) =>
      eventEntry({
        entryType: i === 0 ? 'first-input' : 'event',
        name: 'click',
        startTime: 1030 + i * 190,
        duration: 96 + i * 16,
        processingStart: 1060 + i * 190,
        processingEnd: 1100 + i * 190,
        interactionId: i + 1,
      }),
    );
    observers
      .find((o) => o.types.includes('event'))
      .cb({getEntries: () => clicks});
    await Promise.resolve();
    assert.deepStrictEqual(reports, []);

    // Let cleanup finish before pagehide synchronously reports the winner.
    await flush();
    target.dispatchEvent(new Event('pagehide'));

    assert.deepStrictEqual(reports, [[176, [1960, 2020]]]);
  });

  it('caps quiet hidden buffered LoAFs to ten after the observer delivery task', async () => {
    document.visibilityState = 'hidden';
    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    const frames = Array.from({length: 15}, (_, i) =>
      loafEntry({startTime: 1000 + i * 60, duration: 60}),
    );
    observers
      .find((o) => o.types.includes('long-animation-frame'))
      .cb({getEntries: () => frames});

    for (let i = 0; i < 5; i++) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve));

    observers
      .find((o) => o.types.includes('event'))
      .cb({
        getEntries: () => [
          eventEntry({
            name: 'click',
            startTime: 900,
            duration: 1500,
            processingStart: 950,
            processingEnd: 2400,
            interactionId: 1,
          }),
        ],
      });
    await Promise.resolve();

    assert.strictEqual(reports.length, 1);
    assert.strictEqual(
      reports[0].attribution.longAnimationFrameEntries.length,
      10,
    );
    assert.strictEqual(
      reports[0].attribution.longAnimationFrameEntries[0].startTime,
      1300,
    );
    await flush();
  });

  it('keeps LoAFs for later clicks when hiding after cleanup runs before event processing', async (t) => {
    const idle = [];
    const target = new EventTarget();
    globalThis.requestIdleCallback = (cb) => idle.push(cb);
    globalThis.addEventListener = target.addEventListener.bind(target);
    globalThis.removeEventListener = target.removeEventListener.bind(target);

    const isolatedOnINP = await loadIsolatedOnINP(t);
    const reports = [];
    isolatedOnINP((metric) =>
      reports.push([
        metric.value,
        metric.attribution.longAnimationFrameEntries.map((f) => f.startTime),
      ]),
    );

    const frames = Array.from({length: 15}, (_, i) =>
      loafEntry({startTime: 1000 + i * 60, duration: 60}),
    );
    const click = (startTime, duration, interactionId) =>
      eventEntry({
        name: 'click',
        interactionId,
        startTime,
        duration,
        processingStart: startTime + 30,
        processingEnd: startTime + 70,
      });

    observers
      .find((o) => o.types.includes('long-animation-frame'))
      .cb({getEntries: () => frames});
    await Promise.resolve();
    idle.shift()({});

    observers
      .find((o) => o.types.includes('event'))
      .cb({getEntries: () => [click(1030, 96, 1), click(1220, 104, 2)]});
    await Promise.resolve();
    idle.shift()({});

    document.visibilityState = 'hidden';
    target.dispatchEvent(new Event('visibilitychange'));

    assert.deepStrictEqual(reports, [[104, [1180, 1240]]]);
    await Promise.resolve();
  });

  it('keeps LoAFs across a soft navigation and nested hidden flush after cleanup', async (t) => {
    const idle = [];
    const target = new EventTarget();
    globalThis.requestIdleCallback = (cb) => idle.push(cb);
    globalThis.addEventListener = target.addEventListener.bind(target);
    globalThis.removeEventListener = target.removeEventListener.bind(target);
    const originalTypes = globalThis.PerformanceObserver.supportedEntryTypes;
    globalThis.PerformanceObserver.supportedEntryTypes = [
      ...originalTypes,
      'soft-navigation',
    ];
    try {
      const isolatedOnINP = await loadIsolatedOnINP(t);
      const reports = [];
      let nestedTriggered = false;
      isolatedOnINP(
        (metric) => {
          reports.push([
            metric.navigationType,
            metric.value,
            metric.attribution.longAnimationFrameEntries.map(
              (f) => f.startTime,
            ),
          ]);
          if (!nestedTriggered) {
            nestedTriggered = true;
            observers
              .find((o) => o.types.includes('long-animation-frame'))
              .cb({
                getEntries: () =>
                  Array.from({length: 15}, (_, i) =>
                    loafEntry({startTime: 2000 + i * 60, duration: 60}),
                  ),
              });
            target.dispatchEvent(new Event('visibilitychange'));
          }
        },
        {reportSoftNavs: true},
      );

      const frames = Array.from({length: 15}, (_, i) =>
        loafEntry({startTime: 1000 + i * 60, duration: 60}),
      );
      observers
        .find((o) => o.types.includes('long-animation-frame'))
        .cb({getEntries: () => frames});
      await Promise.resolve();
      idle.shift()({});

      observers
        .find((o) => o.types.includes('event'))
        .cb({
          getEntries: () => [
            eventEntry({
              name: 'click',
              interactionId: 1,
              startTime: 1030,
              duration: 96,
              processingStart: 1060,
              processingEnd: 1100,
            }),
            {
              entryType: 'soft-navigation',
              name: 'https://example.com/next',
              startTime: 1200,
              duration: 0,
              navigationId: 2,
              interactionId: 2,
            },
            eventEntry({
              name: 'click',
              interactionId: 3,
              startTime: 1220,
              duration: 104,
              processingStart: 1250,
              processingEnd: 1290,
            }),
          ],
        });
      await Promise.resolve();
      idle.shift()({});

      document.visibilityState = 'hidden';
      target.dispatchEvent(new Event('visibilitychange'));

      assert.deepStrictEqual(reports, [
        ['navigate', 96, [1000, 1060]],
        ['soft-navigation', 104, [1180, 1240]],
      ]);

      // Drain queued hidden cleanup tasks and confirm the 10-frame cap
      // still applies to the 15 frames delivered during the nested callback.
      await new Promise((resolve) => setTimeout(resolve));
      await new Promise((resolve) => setTimeout(resolve));
      observers
        .find((o) => o.types.includes('event'))
        .cb({
          getEntries: () => [
            eventEntry({
              name: 'click',
              interactionId: 4,
              startTime: 1950,
              duration: 1000,
              processingStart: 2000,
              processingEnd: 2950,
            }),
          ],
        });
      await Promise.resolve();
      target.dispatchEvent(new Event('visibilitychange'));
      assert.strictEqual(reports[2][2].length, 10);
      assert.strictEqual(reports[2][2][0], 2300);
    } finally {
      globalThis.PerformanceObserver.supportedEntryTypes = originalTypes;
    }
  });

  it('keeps frames arriving while a follow-up cleanup is queued', async () => {
    const idle = [];
    globalThis.requestIdleCallback = (cb) => idle.push(cb);
    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    const loafObserver = observers.find((o) =>
      o.types.includes('long-animation-frame'),
    );
    const eventObserver = observers.find((o) => o.types.includes('event'));
    const early = [
      loafEntry({startTime: 1000, duration: 60}),
      loafEntry({startTime: 1060, duration: 60}),
    ];

    loafObserver.cb({getEntries: () => [early[0]]});
    await Promise.resolve();
    loafObserver.cb({getEntries: () => [early[1]]});
    await Promise.resolve();
    // Run both callbacks of the initial cleanup so a follow-up cleanup is queued.
    idle.shift()({});
    idle.shift()({});

    loafObserver.cb({
      getEntries: () =>
        Array.from({length: 15}, (_, i) =>
          loafEntry({startTime: 1120 + i * 60, duration: 60}),
        ),
    });
    eventObserver.cb({
      getEntries: () => [
        eventEntry({
          name: 'click',
          startTime: 1030,
          duration: 96,
          processingStart: 1060,
          processingEnd: 1100,
          interactionId: 5001,
        }),
      ],
    });
    await Promise.resolve();
    while (idle.length) idle.shift()({});

    assert.deepStrictEqual(
      reports[0].attribution.longAnimationFrameEntries,
      early,
    );
  });

  for (const reportAllChanges of [false, true]) {
    it(`drains buffered LoAF records synchronously during capture-phase visibilitychange (reportAllChanges: ${reportAllChanges})`, async (t) => {
      const target = new EventTarget();
      globalThis.addEventListener = target.addEventListener.bind(target);
      globalThis.removeEventListener = target.removeEventListener.bind(target);

      const frames = Array.from({length: 15}, (_, i) =>
        loafEntry({startTime: 1000 + i * 60, duration: 60}),
      );
      const click = eventEntry({
        entryType: 'first-input',
        name: 'click',
        startTime: 1030,
        duration: 96,
        processingStart: 1060,
        processingEnd: 1100,
        interactionId: 8001,
      });

      const queueByType = {
        'long-animation-frame': frames,
        'event': [click],
        'first-input': [],
      };
      globalThis.PerformanceObserver = class {
        static supportedEntryTypes = [
          'event',
          'first-input',
          'long-animation-frame',
        ];
        constructor(cb) {
          this.cb = cb;
          this.types = [];
          this.records = [];
          this.takeRecordsCalls = 0;
          observers.push(this);
        }
        observe({type}) {
          this.types.push(type);
          this.records.push(...(queueByType[type] ?? []));
        }
        disconnect() {}
        takeRecords() {
          this.takeRecordsCalls++;
          return this.records.splice(0);
        }
      };

      const isolatedOnINP = await loadIsolatedOnINP(t);
      const reports = [];
      const listen = (tag) =>
        isolatedOnINP(
          (metric) =>
            reports.push([
              tag,
              metric.value,
              metric.attribution.longAnimationFrameEntries.map(
                (f) => f.startTime,
              ),
            ]),
          {reportAllChanges},
        );
      target.addEventListener(
        'visibilitychange',
        () => {
          if (document.visibilityState === 'hidden') {
            listen('hidden');
          }
        },
        {capture: true, once: true},
      );
      // Registering after the capture listener ensures getVisibilityWatcher()'s
      // capture listener fires right after listen('hidden') in the same hide.
      listen('early');

      document.visibilityState = 'hidden';
      target.dispatchEvent(new Event('visibilitychange'));

      // Both listeners report synchronously during the same visibilitychange
      // dispatch with both overlapping buffered LoAFs drained before attribution.
      assert.deepStrictEqual(reports, [
        ['early', 96, [1000, 1060]],
        ['hidden', 96, [1000, 1060]],
      ]);
      const hiddenLoafObserver = observers
        .filter((o) => o.types.includes('long-animation-frame'))
        .at(-1);
      const hiddenEventObserver = observers
        .filter((o) => o.types.includes('event'))
        .at(-1);
      assert.strictEqual(hiddenEventObserver.records.length, 0);
      assert.strictEqual(hiddenLoafObserver.records.length, 0);
      assert.strictEqual(hiddenLoafObserver.takeRecordsCalls, 1);

      // Drain pending microtasks and hidden cleanup tasks; no duplicate report
      // arrives and the follow-up cleanup still enforces the 10-frame cap on
      // unassociated recent frames while protecting the winning interaction.
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve));
      await new Promise((resolve) => setTimeout(resolve));
      assert.strictEqual(reports.length, 2);

      hiddenEventObserver.cb({
        getEntries: () => [
          eventEntry({
            name: 'click',
            startTime: 900,
            duration: 1500,
            processingStart: 950,
            processingEnd: 2400,
            interactionId: 8002,
          }),
        ],
      });
      await Promise.resolve();
      // When reportAllChanges is false, an already-hidden page waits for the
      // next visibilitychange/pagehide flush to emit the updated value.
      if (!reportAllChanges) {
        assert.strictEqual(reports.length, 2);
        target.dispatchEvent(new Event('visibilitychange'));
      }
      assert.strictEqual(reports.length, 3);
      assert.deepStrictEqual(reports[2], [
        'hidden',
        1500,
        [...frames.slice(0, 2), ...frames.slice(5)].map((f) => f.startTime),
      ]);
      await flush();
    });
  }

  it('preserves LoAF order and avoids duplicates across delivered callbacks and takeRecords()', async (t) => {
    const target = new EventTarget();
    globalThis.addEventListener = target.addEventListener.bind(target);
    globalThis.removeEventListener = target.removeEventListener.bind(target);

    const frame0 = loafEntry({startTime: 1000, duration: 60});
    const frame1 = loafEntry({startTime: 1060, duration: 60});
    const frame2 = loafEntry({startTime: 1120, duration: 60});

    globalThis.PerformanceObserver = class {
      static supportedEntryTypes = [
        'event',
        'first-input',
        'long-animation-frame',
      ];
      constructor(cb) {
        this.cb = cb;
        this.types = [];
        this.records = [];
        observers.push(this);
      }
      observe({type}) {
        this.types.push(type);
      }
      disconnect() {}
      takeRecords() {
        return this.records.splice(0);
      }
    };

    const isolatedOnINP = await loadIsolatedOnINP(t);
    const reports = [];
    isolatedOnINP(
      (metric) =>
        reports.push([
          metric.value,
          metric.attribution.longAnimationFrameEntries.map((f) => f.startTime),
        ]),
      {reportAllChanges: true},
    );

    const loafObserver = observers.find((o) =>
      o.types.includes('long-animation-frame'),
    );
    const eventObserver = observers.find((o) => o.types.includes('event'));

    // First LoAF is delivered via the observer callback; the second remains
    // buffered in the LoAF record queue when the event record queue drains.
    loafObserver.cb({getEntries: () => [frame0]});
    await Promise.resolve();
    loafObserver.records.push(frame1);
    eventObserver.records.push(
      eventEntry({
        name: 'click',
        startTime: 1030,
        duration: 96,
        processingStart: 1060,
        processingEnd: 1100,
        interactionId: 8010,
      }),
    );

    document.visibilityState = 'hidden';
    target.dispatchEvent(new Event('visibilitychange'));

    assert.deepStrictEqual(reports, [[96, [1000, 1060]]]);
    assert.strictEqual(loafObserver.records.length, 0);
    assert.strictEqual(eventObserver.records.length, 0);

    // Later delivery of only the next frame preserves chronological order with
    // zero duplicate entries.
    loafObserver.cb({getEntries: () => [frame2]});
    eventObserver.cb({
      getEntries: () => [
        eventEntry({
          name: 'click',
          startTime: 1020,
          duration: 160,
          processingStart: 1030,
          processingEnd: 1160,
          interactionId: 8011,
        }),
      ],
    });
    await Promise.resolve();

    assert.deepStrictEqual(reports, [
      [96, [1000, 1060]],
      [160, [1000, 1060, 1120]],
    ]);
    await flush();
  });

  it('stays safe when a PerformanceObserver omits takeRecords', async (t) => {
    const target = new EventTarget();
    globalThis.addEventListener = target.addEventListener.bind(target);
    globalThis.removeEventListener = target.removeEventListener.bind(target);

    const click = eventEntry({
      entryType: 'first-input',
      name: 'click',
      startTime: 1030,
      duration: 96,
      processingStart: 1060,
      processingEnd: 1100,
      interactionId: 8020,
    });
    globalThis.PerformanceObserver = class {
      static supportedEntryTypes = [
        'event',
        'first-input',
        'long-animation-frame',
      ];
      constructor(cb) {
        this.cb = cb;
        this.types = [];
        this.records = [];
        observers.push(this);
      }
      observe({type}) {
        this.types.push(type);
        if (type === 'event') {
          this.records.push(click);
        } else if (type === 'long-animation-frame') {
          this.takeRecords = undefined;
        }
      }
      disconnect() {}
      takeRecords() {
        return this.records.splice(0);
      }
    };

    const isolatedOnINP = await loadIsolatedOnINP(t);
    const reports = [];
    const listen = (tag) =>
      isolatedOnINP((metric) =>
        reports.push([
          tag,
          metric.value,
          metric.attribution.longAnimationFrameEntries,
        ]),
      );
    target.addEventListener(
      'visibilitychange',
      () => {
        if (document.visibilityState === 'hidden') {
          listen('hidden');
        }
      },
      {capture: true, once: true},
    );
    listen('early');

    document.visibilityState = 'hidden';
    target.dispatchEvent(new Event('visibilitychange'));

    assert.deepStrictEqual(reports, [
      ['early', 96, []],
      ['hidden', 96, []],
    ]);
    await flush();
  });

  it('still emits INP with buffered LoAF entries when takeRecords throws', async (t) => {
    const target = new EventTarget();
    globalThis.addEventListener = target.addEventListener.bind(target);
    globalThis.removeEventListener = target.removeEventListener.bind(target);
    globalThis.requestIdleCallback = () => 1;

    const isolatedOnINP = await loadIsolatedOnINP(t);
    const reports = [];
    isolatedOnINP((metric) =>
      reports.push([
        metric.value,
        metric.attribution.longAnimationFrameEntries.map((f) => f.startTime),
      ]),
    );

    const loafObserver = observers.find((o) =>
      o.types.includes('long-animation-frame'),
    );
    const eventObserver = observers.find((o) => o.types.includes('event'));
    const frames = [1000, 1060].map((startTime) =>
      loafEntry({startTime, duration: 60}),
    );
    loafObserver.cb({getEntries: () => frames});
    await Promise.resolve();

    let takeRecordsCalls = 0;
    loafObserver.takeRecords = () => {
      takeRecordsCalls++;
      throw new Error('LoAF drain failed');
    };
    const events = [
      eventEntry({
        name: 'click',
        startTime: 1030,
        duration: 96,
        processingStart: 1060,
        processingEnd: 1100,
        interactionId: 8021,
      }),
    ];
    eventObserver.takeRecords = () => events.splice(0);

    target.dispatchEvent(new Event('pagehide'));
    assert.strictEqual(takeRecordsCalls, 1);
    assert.deepStrictEqual(reports, [[96, [1000, 1060]]]);

    await new Promise((resolve) => setImmediate(resolve));
    target.dispatchEvent(new Event('pagehide'));
    assert.strictEqual(takeRecordsCalls, 1);
    assert.deepStrictEqual(reports, [[96, [1000, 1060]]]);
    await flush();
  });

  it('applies the ten-frame cap once quiet cleanup has completed before an event arrives', async () => {
    const idle = [];
    globalThis.requestIdleCallback = (cb) => idle.push(cb);
    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    const frames = Array.from({length: 15}, (_, i) =>
      loafEntry({startTime: 1000 + i * 60, duration: 60}),
    );
    observers
      .find((o) => o.types.includes('long-animation-frame'))
      .cb({getEntries: () => frames});

    await Promise.resolve();
    while (idle.length) idle.shift()({});

    observers
      .find((o) => o.types.includes('event'))
      .cb({
        getEntries: () => [
          eventEntry({
            name: 'click',
            startTime: 1030,
            duration: 96,
            processingStart: 1060,
            processingEnd: 1100,
            interactionId: 5001,
          }),
        ],
      });
    await Promise.resolve();
    while (idle.length) idle.shift()({});

    assert.deepStrictEqual(
      reports[0].attribution.longAnimationFrameEntries,
      [],
    );
  });

  it('keeps overlapping LoAFs when cleanup runs before idle event processing', async () => {
    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    const loafObserver = observers.find((o) =>
      o.types.includes('long-animation-frame'),
    );
    const eventObserver = observers.find((o) => o.types.includes('event'));
    const frame = loafEntry({startTime: 1000, duration: 120});

    // Queue cleanup first, then queue the interaction for the same idle period.
    loafObserver.cb({getEntries: () => [frame]});
    eventObserver.cb({
      getEntries: () => [
        eventEntry({
          name: 'click',
          startTime: 1010,
          duration: 112,
          processingStart: 1020,
          processingEnd: 1100,
          interactionId: 5001,
        }),
      ],
    });

    // A busy page can produce more than ten LoAFs before either task runs.
    loafObserver.cb({
      getEntries: () =>
        Array.from({length: 15}, (_, i) =>
          loafEntry({startTime: 1120 + i * 60, duration: 60}),
        ),
    });
    await flush();

    assert.deepStrictEqual(reports[0].attribution.longAnimationFrameEntries, [
      frame,
    ]);
  });

  it('keeps intervening LoAFs between same-frame pending events when cleanup runs first', async () => {
    const idle = [];
    globalThis.requestIdleCallback = (cb) => idle.push(cb);
    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    const loafObserver = observers.find((o) =>
      o.types.includes('long-animation-frame'),
    );
    const eventObserver = observers.find((o) => o.types.includes('event'));
    const pointerFrame = loafEntry({startTime: 990, duration: 55});
    const gapFrame = loafEntry({startTime: 1050, duration: 60});
    const clickFrame = loafEntry({startTime: 1120, duration: 70});

    // Queue cleanup first, advance its outer idle turn so inner cleanup runs
    // ahead of pending event processing for two same-frame events (renderTime = 1200).
    loafObserver.cb({
      getEntries: () => [
        pointerFrame,
        gapFrame,
        clickFrame,
        ...Array.from({length: 15}, (_, i) =>
          loafEntry({startTime: 1200 + i * 60, duration: 60}),
        ),
      ],
    });
    await Promise.resolve();
    idle.shift()({});

    eventObserver.cb({
      getEntries: () => [
        eventEntry({
          name: 'pointerdown',
          startTime: 1000,
          duration: 200,
          processingStart: 1005,
          processingEnd: 1040,
          interactionId: 5002,
        }),
        eventEntry({
          name: 'click',
          startTime: 1120,
          duration: 80,
          processingStart: 1125,
          processingEnd: 1180,
          interactionId: 5002,
        }),
      ],
    });
    await Promise.resolve();
    while (idle.length) idle.shift()({});

    assert.deepStrictEqual(reports[0].attribution.longAnimationFrameEntries, [
      pointerFrame,
      gapFrame,
      clickFrame,
    ]);
  });

  it('caps pendingLoAFs to MAX_PENDING_FRAMES during periods without interactions', async () => {
    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    const loafObserver = observers.find((o) =>
      o.types.includes('long-animation-frame'),
    );
    assert(loafObserver, 'LoAF observer should be registered');

    // Emit 15 LoAF entries (MAX_PENDING_FRAMES is 10).
    const loafs = Array.from({length: 15}, (_, i) =>
      loafEntry({
        startTime: 1000 + i * 100,
        duration: 80,
      }),
    );

    // Deliver the rest while cleanup is pending. A follow-up cleanup should
    // restore the cap even if no further frames or interactions arrive.
    loafObserver.cb({getEntries: () => loafs.slice(0, 1)});
    loafObserver.cb({getEntries: () => loafs.slice(1)});

    await flush();

    // Dispatch an interaction event whose time range spans all 15 LoAFs.
    // This is only done to observe the current pending LoAFs, since this
    // is an internal buffer that is not otherwise exposed. In reality an
    // interaction would not span this many LoAFs.
    const eventObserver = observers.find((o) => o.types.includes('event'));
    eventObserver.cb({
      getEntries: () => [
        eventEntry({
          name: 'pointerdown',
          startTime: 900,
          duration: 1600,
          processingStart: 950,
          processingEnd: 2500,
          interactionId: 5001,
        }),
      ],
    });

    await flush();

    assert.strictEqual(reports.length, 1);
    const {attribution: a} = reports[0];
    // Without the cap, all 15 LoAFs would be retained in pendingLoAFs.
    // With the cap, only the 10 most recent LoAFs are kept.
    assert.strictEqual(a.longAnimationFrameEntries.length, 10);
    // The oldest retained LoAF should be the 6th entry (startTime 1500), not the 1st (startTime 1000).
    assert.strictEqual(a.longAnimationFrameEntries[0].startTime, 1500);
  });

  it('caps pendingLoAFs when cleanup runs immediately while document is hidden', async () => {
    document.visibilityState = 'hidden';

    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    const loafObserver = observers.find((o) =>
      o.types.includes('long-animation-frame'),
    );
    assert(loafObserver, 'LoAF observer should be registered');

    // Emit 1 LoAF entry while hidden so queueCleanup runs immediately.
    loafObserver.cb({
      getEntries: () => [
        loafEntry({
          startTime: 500,
          duration: 50,
        }),
      ],
    });

    // Emit 15 more LoAF entries.
    const loafs = Array.from({length: 15}, (_, i) =>
      loafEntry({
        startTime: 1000 + i * 100,
        duration: 80,
      }),
    );

    loafObserver.cb({getEntries: () => loafs});

    await flush();

    // Dispatch an interaction event whose time range spans all 16 LoAFs.
    const eventObserver = observers.find((o) => o.types.includes('event'));
    eventObserver.cb({
      getEntries: () => [
        eventEntry({
          name: 'pointerdown',
          startTime: 400,
          duration: 2100,
          processingStart: 450,
          processingEnd: 2500,
          interactionId: 5001,
        }),
      ],
    });

    await flush();

    assert.strictEqual(reports.length, 1);
    const {attribution: a} = reports[0];
    // If cleanupPending was reset to true after synchronous cleanup,
    // subsequent entries would not be cleaned up and all 16 LoAFs would be retained.
    assert.strictEqual(a.longAnimationFrameEntries.length, 10);
    // The oldest retained LoAF should be the 7th entry (startTime 1500), not the 1st (startTime 500).
    assert.strictEqual(a.longAnimationFrameEntries[0].startTime, 1500);
  });
  it('only counts script, style and layout time up to the next paint when a modal dialog is shown', async () => {
    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    // A click handler calls `alert()`, so the event ends when the dialog is
    // shown at 1104 but the handler keeps running until it closes at 3000.
    observers
      .find((o) => o.types.includes('long-animation-frame'))
      .cb({
        getEntries: () => [
          loafEntry({
            startTime: 1005,
            duration: 2010,
            renderStart: 3002,
            styleAndLayoutStart: 3005,
            scripts: [
              {
                startTime: 1010,
                duration: 1990,
                forcedStyleAndLayoutDuration: 0,
              },
              {
                startTime: 3000,
                duration: 2,
                forcedStyleAndLayoutDuration: 0,
              },
            ],
          }),
        ],
      });
    observers
      .find((o) => o.types.includes('event'))
      .cb({
        getEntries: () => [
          eventEntry({
            name: 'click',
            startTime: 1000,
            duration: 104,
            processingStart: 1010,
            processingEnd: 3000,
            interactionId: 6001,
          }),
        ],
      });

    await flush();

    assert.strictEqual(reports.length, 1);
    const {attribution: a, value} = reports[0];
    assert.strictEqual(value, 104);
    assert.strictEqual(a.processingDuration, 94);
    assert.strictEqual(a.totalScriptDuration, 94);
    assert.strictEqual(a.longestScript.intersectingDuration, 94);
    assert.strictEqual(a.longestScript.subpart, 'processing-duration');
    assert.strictEqual(a.totalStyleAndLayoutDuration, 0);
  });

  it('includes style and layout from the first LoAF when a modal dialog ends an interaction spanning two LoAFs', async () => {
    const reports = [];
    onINP((metric) => reports.push(metric), {reportAllChanges: true});

    observers
      .find((o) => o.types.includes('long-animation-frame'))
      .cb({
        getEntries: () => [
          loafEntry({
            startTime: 900,
            duration: 120,
            renderStart: 910,
            styleAndLayoutStart: 920,
          }),
          loafEntry({
            startTime: 1020,
            duration: 1995,
            renderStart: 3002,
            styleAndLayoutStart: 3005,
            scripts: [
              {
                startTime: 1025,
                duration: 1975,
                forcedStyleAndLayoutDuration: 0,
              },
            ],
          }),
        ],
      });
    observers
      .find((o) => o.types.includes('event'))
      .cb({
        getEntries: () => [
          eventEntry({
            name: 'click',
            startTime: 1000,
            duration: 104,
            processingStart: 1025,
            processingEnd: 3000,
            interactionId: 6001,
          }),
        ],
      });

    await flush();

    assert.strictEqual(reports.length, 1);
    const {attribution: a, value} = reports[0];
    assert.strictEqual(value, 104);
    assert.strictEqual(a.longAnimationFrameEntries.length, 2);
    assert.strictEqual(a.totalScriptDuration, 79);
    assert.strictEqual(a.totalStyleAndLayoutDuration, 20);
    assert.strictEqual(a.totalPaintDuration, 0);
    assert.strictEqual(a.totalUnattributedDuration, 5);
    assert.strictEqual(
      a.totalScriptDuration +
        a.totalStyleAndLayoutDuration +
        a.totalPaintDuration +
        a.totalUnattributedDuration,
      value,
    );
  });
});
