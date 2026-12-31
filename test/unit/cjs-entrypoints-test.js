import {describe, it} from 'node:test';
import assert from 'assert';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const entries = [
  'web-vitals',
  'web-vitals/attribution',
  'web-vitals/attribution.js',
];

describe('CommonJS entry points', () => {
  for (const entry of entries) {
    it(`loads ${entry} in Node without browser globals`, () => {
      assert.equal(typeof globalThis.window, 'undefined');
      assert.equal(typeof globalThis.document, 'undefined');
      const target =
        entry === 'web-vitals'
          ? '../../dist/web-vitals.umd.cjs'
          : '../../dist/web-vitals.attribution.umd.cjs';
      assert.equal(
        require.resolve(entry),
        fileURLToPath(new URL(target, import.meta.url)),
      );
      const metrics = require(entry);

      for (const name of ['onCLS', 'onFCP', 'onINP', 'onLCP', 'onTTFB']) {
        assert.equal(typeof metrics[name], 'function', `${entry}: ${name}`);
      }
      assert.deepEqual(metrics.CLSThresholds, [0.1, 0.25]);
      assert.deepEqual(metrics.FCPThresholds, [1800, 3000]);
      assert.deepEqual(metrics.INPThresholds, [200, 500]);
      assert.deepEqual(metrics.LCPThresholds, [2500, 4000]);
      assert.deepEqual(metrics.TTFBThresholds, [800, 1800]);
    });
  }
});
