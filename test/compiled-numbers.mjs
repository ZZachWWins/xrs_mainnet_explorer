// The compiled views pass every figure they draw to the page's number writer (ui_numbers.py, last
// patch of the build). Tests of the earlier patches compare the bundle with what those patches
// wrote, so they read it as it was before that last step: each replacement undone, exactly once.
import {readFileSync} from 'node:fs';

/** The replacement table shared with ui_numbers.py: [{label, before, after}]. */
export const NUMBER_PATCHES = Object.freeze(JSON.parse(readFileSync(new URL('../ui_numbers.json', import.meta.url), 'utf8')));

/** The bundle as the patches before ui_numbers left it. Throws if a replacement is not there exactly once. */
export function beforeNumberPatches(code) {
  for (const {label, before, after} of NUMBER_PATCHES) {
    const count = code.split(after).length - 1;
    if (count !== 1) throw new Error(`Number patch "${label}" is in the bundle ${count} times, expected once`);
    code = code.replace(after, () => before);
  }
  return code;
}
