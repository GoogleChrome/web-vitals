/*
 * Copyright 2022 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {getLoadState} from '../lib/getLoadState.js';
import {getSelector} from '../lib/getSelector.js';
import {initUnique} from '../lib/initUnique.js';
import {
  InteractionManager,
  type Interaction,
} from '../lib/InteractionManager.js';
import {observe} from '../lib/observe.js';
import {whenIdleOrHidden} from '../lib/whenIdleOrHidden.js';
import {onINP as unattributedOnINP} from '../onINP.js';
import type {
  INPAttribution,
  INPAttributionReportOpts,
  INPMetric,
  INPMetricWithAttribution,
  INPLongestScriptSummary,
} from '../types.js';

interface pendingEntriesGroup {
  startTime: DOMHighResTimeStamp;
  processingStart: DOMHighResTimeStamp;
  processingEnd: DOMHighResTimeStamp;
  renderTime: DOMHighResTimeStamp;
  entries: PerformanceEventTiming[];
}

// The maximum number of previous frames for which data is kept.
// Storing data about previous frames is necessary to handle cases where event
// and LoAF entries are dispatched out of order, and so a buffer of previous
// frame data is needed to determine various bits of INP attribution once all
// the frame-related data has come in.
// In most cases this out-of-order data is only off by a frame or two, so
// keeping the most recent 10 should be more than sufficient.
const MAX_PENDING_FRAMES = 10;

/**
 * Calculates the [INP](https://web.dev/articles/inp) value for the current
 * page and calls the `callback` function once the value is ready, along with
 * the `event` performance entries reported for that interaction. The reported
 * value is a `DOMHighResTimeStamp`.
 *
 * A custom `durationThreshold` configuration option can optionally be passed
 * to control what `event-timing` entries are considered for INP reporting. The
 * default threshold is `40`, which means INP scores of less than 40 will not
 * be reported. To avoid reporting no interactions in these cases, the library
 * will fall back to the input delay of the first interaction. Note that this
 * will not affect your 75th percentile INP value unless that value is also
 * less than 40 (well below the recommended
 * [good](https://web.dev/articles/inp#what_is_a_good_inp_score) threshold).
 *
 * A custom `includeProcessedEventEntries` configuration option can optionally
 * be passed to control whether the `processedEventEntries` array in the
 * attribution object is populated. The default value is `false`.
 *
 * If the `reportAllChanges` configuration option is set to `true`, the
 * `callback` function will be called as soon as the value is initially
 * determined as well as any time the value changes throughout the page
 * lifespan.
 *
 * _**Important:** INP should be continually monitored for changes throughout
 * the entire lifespan of a page—including if the user returns to the page after
 * it has been hidden/backgrounded. However, since browsers often [will not fire
 * additional callbacks once the user has backgrounded a
 * page](https://developer.chrome.com/blog/page-lifecycle-api/#advice-hidden),
 * `callback` is always called when the page's visibility state changes to
 * hidden. As a result, the `callback` function might be called multiple times
 * during the same page load._
 */
export const onINP = (
  onReport: (metric: INPMetricWithAttribution) => void,
  opts: INPAttributionReportOpts = {},
) => {
  // Clone the opts object to ensure it's unique, so we can initialize a
  // single instance of the `InteractionManager` class that's shared only with
  // this function invocation and the `unattributedOnINP()` invocation below
  // (which is passed the same `opts` object).
  opts = Object.assign({}, opts);

  const interactionManager = initUnique(opts, InteractionManager);

  // A list of LoAF entries that have been dispatched and could potentially
  // intersect with the INP candidate interaction. Note that periodically this
  // list is cleaned up and entries that are known to not match INP are removed.
  let pendingLoAFs: PerformanceLongAnimationFrameTiming[] = [];

  // An array of groups of all the event timing entries that occurred within a
  // particular frame. Note that periodically this array is cleaned up and entries
  // that are known to not match INP are removed.
  let pendingEntriesGroups: pendingEntriesGroup[] = [];

  // The `processingEnd` time of most recently-processed event, chronologically.
  let latestProcessingEnd: number = 0;

  // A WeakMap to look up the event-timing-entries group of a given entry.
  // Note that this only maps from "important" entries: either the first input or
  // those with an `interactionId`.
  const entryToEntriesGroupMap: WeakMap<
    PerformanceEventTiming,
    pendingEntriesGroup
  > = new WeakMap();

  // A mapping of interactionIds to the target Node.
  const interactionTargetMap: WeakMap<Interaction, string> = new WeakMap();

  // A boolean flag indicating whether or not a cleanup task has been queued.
  let cleanupPending = false;

  /**
   * Adds new LoAF entries to the `pendingLoAFs` list.
   */
  const handleLoAFEntries = (
    entries: PerformanceLongAnimationFrameTiming[],
  ) => {
    pendingLoAFs = pendingLoAFs.concat(entries);
    queueCleanup();
  };

  const saveInteractionTarget = (interaction: Interaction) => {
    if (!interactionTargetMap.get(interaction)) {
      // Use find to get first selector
      const node = interaction.entries.find((e) => e.target)?.target;
      if (node) {
        const customTarget = opts.generateTarget?.(node) ?? getSelector(node);
        interactionTargetMap.set(interaction, customTarget);
      } else {
        // Fall back to targetSelector
        const selector = interaction.entries.find(
          (e) => e.targetSelector,
        )?.targetSelector;
        if (selector) {
          interactionTargetMap.set(interaction, selector);
        }
      }
    }
  };

  /**
   * Groups entries that were presented within the same animation frame by
   * a common `renderTime`. This function works by referencing
   * `pendingEntriesGroups` and using an existing render time if one is found
   * (otherwise creating a new one). This function also adds all interaction
   * entries to an `entryToRenderTimeMap` WeakMap so that the "grouped" entries
   * can be looked up later.
   */
  const groupEntriesByRenderTime = (entry: PerformanceEventTiming) => {
    const renderTime = entry.startTime + entry.duration;
    let group;

    // Update `latestProcessingEnd` to correspond to the `processingEnd`
    // value of the most recently dispatched `event` entry.
    latestProcessingEnd = Math.max(latestProcessingEnd, entry.processingEnd);

    // Iterate over all previous render times in reverse order to find a match.
    // Go in reverse since the most likely match will be at the end.
    for (let i = pendingEntriesGroups.length - 1; i >= 0; i--) {
      const potentialGroup = pendingEntriesGroups[i];

      // If a group's render time is within 8ms of the entry's render time,
      // assume they were part of the same frame and add it to the group.
      if (Math.abs(renderTime - potentialGroup.renderTime) <= 8) {
        group = potentialGroup;
        group.startTime = Math.min(entry.startTime, group.startTime);
        group.processingStart = Math.min(
          entry.processingStart,
          group.processingStart,
        );
        group.processingEnd = Math.max(
          entry.processingEnd,
          group.processingEnd,
        );
        // processedEventEntries can be quite large, so only include them if
        // the user explicitly requests them (default is to include).
        if (opts.includeProcessedEventEntries) {
          group.entries.push(entry);
        }

        break;
      }
    }

    // If there was no matching group, assume this is a new frame.
    if (!group) {
      group = {
        startTime: entry.startTime,
        processingStart: entry.processingStart,
        processingEnd: entry.processingEnd,
        renderTime,
        // processedEventEntries can be quite large, so only include them if
        // the user explicitly requests them (default is to include).
        entries: opts.includeProcessedEventEntries ? [entry] : [],
      };

      pendingEntriesGroups.push(group);
    }

    // Store the grouped render time for this entry for reference later.
    if (entry.interactionId) {
      entryToEntriesGroupMap.set(entry, group);
    }

    queueCleanup();
  };

  const queueCleanup = () => {
    // Queue cleanup of entries that are not part of any INP candidates.
    if (!cleanupPending) {
      cleanupPending = true;
      // Keep frames across one idle turn and protect events waiting in the
      // shared queue so cleanup cannot evict them before processing runs.
      // Keep the original array since later deliveries may insert older frames.
      const frames = pendingLoAFs;
      whenIdleOrHidden(() =>
        whenIdleOrHidden(() => {
          // Defer hidden cleanups to the next task so buffered or batched
          // event entries are processed before LoAFs are pruned.
          if (document.visibilityState === 'hidden') {
            setTimeout(() => cleanupEntries(frames));
          } else {
            cleanupEntries(frames);
          }
        }),
      );
    }
  };

  const cleanupEntries = (frames: typeof pendingLoAFs) => {
    // Create a set of entries groups that are part of the longest
    // interactions (for faster lookup below).
    const longestInteractionGroups = new Set(
      interactionManager._longestInteractionList.map((i) => {
        return entryToEntriesGroupMap.get(i.entries[0]);
      }),
    );

    // Clean up the `pendingEntriesGroups` list so it doesn't grow endlessly.
    // Keep any groups that:
    // 1) Correspond to one of the current longest interactions, OR
    // 2) Are part of one of the most recent set of frames (which is
    //    determined by checking if the index in the group is within
    //    `MAX_PENDING_FRAMES` of the group's length).
    const minIndexToKeep = pendingEntriesGroups.length - MAX_PENDING_FRAMES;
    pendingEntriesGroups = pendingEntriesGroups.filter((group, i) => {
      // Check index first because it's faster.
      return i >= minIndexToKeep || longestInteractionGroups.has(group);
    });

    // Create a set of LoAF entries that intersect with entries in the newly
    // cleaned up `pendingEntriesGroups` (for faster lookup below).
    const intersectingLoAFs: Set<PerformanceLongAnimationFrameTiming> =
      new Set();

    const protectLoAFs = (
      start: DOMHighResTimeStamp,
      end: DOMHighResTimeStamp,
    ) => {
      for (const loaf of getIntersectingLoAFs(start, end)) {
        intersectingLoAFs.add(loaf);
      }
    };

    for (const group of pendingEntriesGroups) {
      protectLoAFs(group.startTime, group.processingEnd);
    }

    // Events waiting for idle processing do not have a group yet.
    for (const entry of interactionManager._getPendingEntries?.() ?? []) {
      if ('processingEnd' in entry) {
        protectLoAFs(
          entry.startTime,
          Math.max(entry.processingEnd, entry.startTime + entry.duration),
        );
      }
    }

    // Clean up the `pendingLoAFs` list so it doesn't grow endlessly.
    // Keep all LoAFs that either:
    // 1) Intersect with one of the above pending entries groups, OR
    // 2) Are recent enough to match a future event, OR
    // 3) Arrived or shifted position while waiting for event processing.
    const minLoAFIndexToKeep = frames.length - MAX_PENDING_FRAMES;
    const receivedMoreLoAFs = pendingLoAFs !== frames;
    pendingLoAFs = pendingLoAFs.filter((loaf, i) => {
      return (
        frames[i] !== loaf ||
        intersectingLoAFs.has(loaf) ||
        (i >= minLoAFIndexToKeep && loaf.startTime > latestProcessingEnd)
      );
    });

    cleanupPending = false;
    if (receivedMoreLoAFs) {
      queueCleanup();
    }
  };

  interactionManager._onBeforeProcessingEntry = groupEntriesByRenderTime;
  interactionManager._onAfterProcessingINPCandidate = saveInteractionTarget;

  const getIntersectingLoAFs = (
    start: DOMHighResTimeStamp,
    end: DOMHighResTimeStamp,
  ) => {
    const intersectingLoAFs: PerformanceLongAnimationFrameTiming[] = [];

    for (const loaf of pendingLoAFs) {
      // If the LoAF ends before the given start time, ignore it.
      if (loaf.startTime + loaf.duration < start) continue;

      // If the LoAF starts after the given end time, ignore it and all
      // subsequent pending LoAFs (because they're in time order).
      if (loaf.startTime > end) break;

      // Still here? If so this LoAF intersects with the interaction.
      intersectingLoAFs.push(loaf);
    }
    return intersectingLoAFs;
  };

  const attributeLoAFDetails = (attribution: INPAttribution) => {
    const interactionTime = attribution.interactionTime;
    const nextPaintTime = attribution.nextPaintTime;

    // If there is no LoAF data, interactionTime or paintTime
    // then nothing further to attribute here.
    if (
      !attribution.longAnimationFrameEntries?.length ||
      !interactionTime ||
      !nextPaintTime
    ) {
      return;
    }
    const inputDelay = attribution.inputDelay;
    const processingDuration = attribution.processingDuration;

    // Stats across all LoAF entries and scripts.
    let totalScriptDuration = 0;
    let totalStyleAndLayoutDuration = 0;
    let totalPaintDuration = 0;
    let longestScriptDuration = 0;
    let longestScriptEntry: PerformanceScriptTiming | undefined;
    let longestScriptSubpart: INPLongestScriptSummary['subpart'] | undefined;

    for (const loafEntry of attribution.longAnimationFrameEntries) {
      if (loafEntry.styleAndLayoutStart) {
        // Model (e.g. alert()) can end INP paint time early, so cap end time
        // to nextPaintTime.
        const loafEnd = Math.min(
          loafEntry.startTime + loafEntry.duration,
          nextPaintTime,
        );
        // A frame can still be rendering in previous LoAF when an interaction starts
        // so only include any style and layout time after interactionTime
        const styleAndLayoutStart = Math.max(
          loafEntry.styleAndLayoutStart,
          interactionTime,
        );
        const styleAndLayoutDuration = loafEnd - styleAndLayoutStart;
        if (styleAndLayoutDuration > 0) {
          totalStyleAndLayoutDuration += styleAndLayoutDuration;
        }
      }

      for (const script of loafEntry.scripts) {
        // Scripts can keep running after the next paint when a modal dialog
        // (e.g. `alert()`) ends the event early, so only count the part
        // between the interaction and the next paint.
        // See: https://github.com/GoogleChrome/web-vitals/issues/492
        const intersectingScriptDuration =
          Math.min(script.startTime + script.duration, nextPaintTime) -
          Math.max(interactionTime, script.startTime);
        if (intersectingScriptDuration <= 0) {
          continue;
        }
        // Since forcedStyleAndLayoutDuration doesn't provide timestamps, we
        // apportion the total based on the intersectingScriptDuration. Not
        // correct depending on when it occurred, but the best we can do.
        const intersectingForceStyleAndLayoutDuration = script.duration
          ? (intersectingScriptDuration / script.duration) *
            script.forcedStyleAndLayoutDuration
          : 0;
        // For scripts we exclude forcedStyleAndLayout (same as DevTools does
        // in its summary totals) and instead include that in
        // totalStyleAndLayoutDuration
        totalScriptDuration +=
          intersectingScriptDuration - intersectingForceStyleAndLayoutDuration;
        totalStyleAndLayoutDuration += intersectingForceStyleAndLayoutDuration;

        if (intersectingScriptDuration > longestScriptDuration) {
          // Set the subpart this occurred in.
          longestScriptSubpart =
            script.startTime < interactionTime + inputDelay
              ? 'input-delay'
              : script.startTime >=
                  interactionTime + inputDelay + processingDuration
                ? 'presentation-delay'
                : 'processing-duration';

          longestScriptEntry = script;
          longestScriptDuration = intersectingScriptDuration;
        }
      }
    }

    // Calculate the totalPaintDuration from the last LoAF after
    // presentationDelay starts (where available)
    const lastLoAF = attribution.longAnimationFrameEntries.at(-1);
    const lastLoAFEndTime = lastLoAF
      ? lastLoAF.startTime + lastLoAF.duration
      : 0;
    if (lastLoAFEndTime >= interactionTime + inputDelay + processingDuration) {
      // Event durations are rounded to the nearest 8ms, so `nextPaintTime` can
      // land a few ms before the LoAF end. Clamp so this is never negative.
      totalPaintDuration = Math.max(0, nextPaintTime - lastLoAFEndTime);
    }

    if (longestScriptEntry && longestScriptSubpart) {
      attribution.longestScript = {
        entry: longestScriptEntry,
        subpart: longestScriptSubpart,
        intersectingDuration: longestScriptDuration,
      };
    }
    attribution.totalScriptDuration = totalScriptDuration;
    attribution.totalStyleAndLayoutDuration = totalStyleAndLayoutDuration;
    attribution.totalPaintDuration = totalPaintDuration;
    attribution.totalUnattributedDuration =
      nextPaintTime -
      interactionTime -
      totalScriptDuration -
      totalStyleAndLayoutDuration -
      totalPaintDuration;
  };

  const attributeINP = (metric: INPMetric): INPMetricWithAttribution => {
    // Soft navs and bfcache can have a dummy INP as no first-input entry to
    // fall back on so we report dummy values when the interactionCount has
    // gone up, even if no entry was emitted.
    // See https://github.com/GoogleChrome/web-vitals/issues/724
    // All other INPs should have at least one entry, but we'll do same dummy
    // processing if they don't for some reason.
    if (metric.entries.length === 0) {
      const navStartTime = metric.navigationStartTime || 0;
      const attribution: INPAttribution = {
        processedEventEntries: [],
        longAnimationFrameEntries: [],
        inputDelay: 0,
        processingDuration: 0,
        presentationDelay: metric.value,
        loadState: getLoadState(navStartTime),
      };
      return Object.assign(metric, {attribution});
    }

    const firstEntry = metric.entries[0];
    const group = entryToEntriesGroupMap.get(firstEntry)!;

    // `group.processingStart` is the earliest processing start across *all*
    // events presented in this frame, which can predate this interaction's
    // `startTime` (e.g. a long `pointerover` handler that was still running
    // when the user clicked). Clamp so `inputDelay` is never negative.
    const processingStart = Math.max(
      group.processingStart,
      firstEntry.startTime,
    );

    // Due to the fact that durations can be rounded down to the nearest 8ms,
    // we have to clamp `nextPaintTime` so it doesn't appear to occur before
    // processing starts. Note: we can't use `processingEnd` since processing
    // can extend beyond the event duration in some cases (see next comment).
    const nextPaintTime = Math.max(
      firstEntry.startTime + firstEntry.duration,
      processingStart,
    );
    // For the purposes of attribution, clamp `processingEnd` to `nextPaintTime`,
    // so processing is never reported as taking longer than INP (which can
    // happen via the web APIs in the case of sync modals, e.g. `alert()`).
    // See: https://github.com/GoogleChrome/web-vitals/issues/492
    const processingEnd = Math.min(group.processingEnd, nextPaintTime);

    // Sort the entries in processing time order.
    const processedEventEntries = group.entries.sort((a, b) => {
      return a.processingStart - b.processingStart;
    });

    const longAnimationFrameEntries: PerformanceLongAnimationFrameTiming[] =
      getIntersectingLoAFs(firstEntry.startTime, processingEnd);

    const interaction = interactionManager._longestInteractionMap.get(
      firstEntry.interactionId,
    );

    const attribution: INPAttribution = {
      // TS flags the next line because `interactionTargetMap.get()` might
      // return `undefined`, but we ignore this assuming the user knows what
      // they are doing.
      interactionTarget: interactionTargetMap.get(interaction!)!,
      interactionType: firstEntry.name.startsWith('key')
        ? 'keyboard'
        : 'pointer',
      interactionTime: firstEntry.startTime,
      nextPaintTime: nextPaintTime,
      processedEventEntries: processedEventEntries,
      longAnimationFrameEntries: longAnimationFrameEntries,
      inputDelay: processingStart - firstEntry.startTime,
      processingDuration: processingEnd - processingStart,
      presentationDelay: nextPaintTime - processingEnd,
      loadState: getLoadState(firstEntry.startTime),
      longestScript: undefined,
      totalScriptDuration: undefined,
      totalStyleAndLayoutDuration: undefined,
      totalPaintDuration: undefined,
      totalUnattributedDuration: undefined,
    };

    attributeLoAFDetails(attribution);

    // Use `Object.assign()` to ensure the original metric object is returned.
    return Object.assign(metric, {attribution});
  };

  // Start observing LoAF entries for attribution.
  const loafPO = observe(['long-animation-frame'], handleLoAFEntries, opts);

  unattributedOnINP((metric: INPMetric) => {
    // Drain any buffered LoAF records synchronously before attributing so
    // reports triggered before the observer callback runs (e.g. a listener
    // registered in a capture-phase visibilitychange handler) see them.
    let loafRecords: PerformanceEntryList | undefined;
    try {
      loafRecords = loafPO?.takeRecords?.();
    } catch {
      // Do nothing.
    }
    if (loafRecords?.length) {
      handleLoAFEntries(loafRecords as PerformanceLongAnimationFrameTiming[]);
    }
    onReport(attributeINP(metric));
  }, opts);
};
