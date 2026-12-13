import assert from "node:assert/strict";
import test from "node:test";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { atLeastVersion, requirePiVersion } from "../extensions/anthropic-compat/pi-version.ts";

test("requires Pi 1.10.0 or later at load time", () => {
  for (const version of ["1.10.0", "1.10.1", "1.11.0", "2.0.0"]) {
    assert.equal(atLeastVersion(version, "1.10.0"), true, version);
  }
  for (const version of [
    "0.99.0",
    "0.99.2",
    "1.0.4",
    "1.1.0",
    "1.2.0",
    "1.3.0",
    "1.4.0",
    "1.4.9",
    "1.5.0",
    "1.5.1",
    "1.5.2",
    "1.6.0",
    "1.6.1",
    "1.7.0",
    "1.8.0",
    "1.9.0",
    "1.9.1",
    "1.10.0-rc.1",
    "",
    "latest",
    undefined,
  ]) {
    assert.equal(atLeastVersion(version, "1.10.0"), false, String(version));
  }
  assert.doesNotThrow(() => requirePiVersion("pi-anthropic-compat", VERSION));
  assert.throws(() => requirePiVersion("pi-anthropic-compat", "1.9.1"), {
    message:
      "pi-anthropic-compat requires Pi 1.10.0 or later, but the running Pi reports Pi 1.9.1. " +
      "Exit Pi and start Pi 1.10.0 or later. /reload cannot upgrade the running runtime.",
  });
});
