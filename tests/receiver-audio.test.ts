import assert from "node:assert/strict";
import { test } from "node:test";

async function audioPolicy() {
  const path = "../src/lib/receiver-audio";
  const policy = await import(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ERR_MODULE_NOT_FOUND" || !String(error.message).includes("/receiver-audio")) throw error;
    return null;
  }) as {
    parseListeningPreferences: (value: string) => Record<string, unknown>;
    listeningPreference: (prefs: Record<string, unknown>, module: string) => unknown;
    listeningOutput: (volume: number, muted: boolean, ducked: boolean, ownsOutput: boolean) => unknown;
    updateAudioClaim: (current: object, incoming: object) => unknown;
  } | null;
  assert.ok(policy, "receiver audio policy is missing");
  return policy;
}

test("listening preferences reject invalid values without changing other modules", async () => {
  const { parseListeningPreferences, listeningPreference } = await audioPolicy();
  const prefs = parseListeningPreferences('{"fm":{"volume":0.6,"muted":true,"eq":"music"},"pmr":{"volume":4,"muted":"false","eq":"invalid"},"unknown":{"volume":0.2}}');
  assert.deepEqual(listeningPreference(prefs, "fm"), { volume: 0.6, muted: true, eq: "music" });
  assert.deepEqual(listeningPreference(prefs, "pmr"), { volume: 1, muted: false, eq: "flat" });
  assert.deepEqual(listeningPreference(prefs, "airband"), { volume: 1, muted: false, eq: "flat" });
  assert.equal(Object.keys(prefs).includes("unknown"), false);
  assert.deepEqual(parseListeningPreferences("corrupted"), {});
});

test("output attenuation uses the current level and does not undo explicit silence", async () => {
  const { listeningOutput } = await audioPolicy();
  assert.deepEqual(listeningOutput(0.8, false, false, true), { volume: 0.8, muted: false });
  assert.deepEqual(listeningOutput(0.8, false, true, true), { volume: 0.2, muted: false });
  assert.deepEqual(listeningOutput(0.4, true, false, true), { volume: 0.4, muted: true });
  assert.deepEqual(listeningOutput(0, false, true, true), { volume: 0, muted: false });
  assert.deepEqual(listeningOutput(0.8, false, false, false), { volume: 0.8, muted: true });
});

test("only the latest tab claim wins and another tab cannot clear it", async () => {
  const { updateAudioClaim } = await audioPolicy();
  const first = { tab: "a", sequence: 10 };
  const second = { tab: "b", sequence: 11 };
  assert.deepEqual(updateAudioClaim(first, second), second);
  assert.deepEqual(updateAudioClaim(second, { ...first, released: true }), second);
  const release = { ...second, released: true };
  assert.deepEqual(updateAudioClaim(second, release), release);
  assert.deepEqual(updateAudioClaim(release, second), release);
  assert.deepEqual(updateAudioClaim(release, { tab: "a", sequence: 12 }), { tab: "a", sequence: 12 });
  assert.deepEqual(updateAudioClaim(first, { tab: "b", sequence: 10 }), { tab: "b", sequence: 10 });
});
