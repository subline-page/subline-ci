/**
 * Runs after EVERY test in the suite: no code path may have handed Discord's
 * toast anything but a ToastData object with a valid variant. The stub
 * throws on a bad call and toast() swallows the throw (as it must in
 * Discord), so without this check a wrong-shape call would only look like a
 * missing toast. __resetWebpackCommon leaves badToastCalls alone, so a test
 * file's own reset cannot hide a bad call from this check.
 */
import { badToastCalls } from "./stubs/webpack-common";
import { afterEach, expect } from "vitest";

afterEach(() => {
    const bad = badToastCalls.splice(0);
    expect(bad, "showToast was called without a valid ToastData object").toEqual([]);
});
