// 0.4 browser execution: isolated sessions, replayable journeys, recovery from
// a save whose answer was lost, and minimal proof. Everything runs against the
// stand-in browser and the synthetic org in tests/fixtures/browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JOURNEY_IDS, runJourney } from './fixtures/browser/journeys.mjs';

const show = (v) => JSON.stringify(v, null, 1);

// ------------------------------------------------------------------ the twelve journeys

for (const id of JOURNEY_IDS) {
  test(`journey ${id}: the business oracle is met and the negative control is caught`, async () => {
    const r = await runJourney(id, { seed: 3 });
    assert.equal(r.oracle.ok, true, `oracle: ${show(r.oracle)}`);
    assert.equal(r.control.ok, true, `control: ${show(r.control)}`);
  });
}
