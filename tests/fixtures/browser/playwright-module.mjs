// A module shaped like Playwright (it has chromium.launchPersistentContext), so
// that a test can show where the engine loads Playwright from. It is the API
// stand-in of playwright-api.mjs with an empty page.
import { createPlaywrightApi } from './playwright-api.mjs';

export const { chromium } = createPlaywrightApi();
