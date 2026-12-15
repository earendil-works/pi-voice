import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readSettings, settingsForModel, writeSettings } from "../src/settings.js";
import { DEFAULT_CLEANUP_PROMPT } from "../src/transcript-cleanup.js";

const MODEL = "parakeet-unified-en-0.6b";
const OPTIONS = { shortcut: "ctrl+alt+z" };

async function isolatedSettings(t: TestContext): Promise<string> {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const directory = await mkdtemp(join(tmpdir(), "pi-voice-cleanup-settings-test-"));
  process.env.PI_CODING_AGENT_DIR = directory;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test("new settings have transcript cleanup off, with no custom prompt or model", () => {
  const settings = settingsForModel(MODEL, "/tmp/model", OPTIONS);
  assert.deepEqual(settings.cleanup, { enabled: false, includeConversationContext: false });
});

test("cleanup options passed to settingsForModel are kept", () => {
  const cleanup = {
    enabled: true,
    prompt: "Custom prompt",
    model: { provider: "openai", id: "gpt-cheap" },
    includeConversationContext: true,
  };
  assert.deepEqual(settingsForModel(MODEL, "/tmp/model", { ...OPTIONS, cleanup }).cleanup, cleanup);
});

test("cleanup settings round-trip through the settings file without a prompt unless customized", async (t) => {
  const directory = await isolatedSettings(t);
  await writeSettings(settingsForModel(MODEL, "/tmp/model", { ...OPTIONS, cleanup: { enabled: true, includeConversationContext: false } }));
  const onDisk = JSON.parse(await readFile(join(directory, "pi-voice.json"), "utf8"));
  assert.equal(onDisk.cleanup.enabled, true);
  assert.equal("prompt" in onDisk.cleanup, false);
  assert.equal("model" in onDisk.cleanup, false);

  const { settings, warning } = await readSettings();
  assert.equal(warning, undefined);
  assert.deepEqual(settings?.cleanup, { enabled: true, includeConversationContext: false });
});

test("a missing cleanup block reads as off without invalidating the settings", async (t) => {
  const directory = await isolatedSettings(t);
  const { cleanup: _, ...withoutCleanup } = settingsForModel(MODEL, "/tmp/model", OPTIONS);
  await writeFile(join(directory, "pi-voice.json"), JSON.stringify(withoutCleanup), "utf8");
  const { settings, warning } = await readSettings();
  assert.equal(warning, undefined);
  assert.equal(settings?.cleanup.enabled, false);
});

test("malformed cleanup fields are dropped one by one, keeping the valid ones", async (t) => {
  const directory = await isolatedSettings(t);
  const base = settingsForModel(MODEL, "/tmp/model", OPTIONS);
  await writeFile(join(directory, "pi-voice.json"), JSON.stringify({
    ...base,
    cleanup: { enabled: "yes", prompt: "   ", model: { provider: 1 }, includeConversationContext: true },
  }), "utf8");
  const { settings } = await readSettings();
  assert.deepEqual(settings?.cleanup, { enabled: false, includeConversationContext: true });
});

test("the default prompt is never written as a custom prompt", () => {
  assert.ok(DEFAULT_CLEANUP_PROMPT.length > 0);
  assert.equal(settingsForModel(MODEL, "/tmp/model", OPTIONS).cleanup.prompt, undefined);
});

test("thinking defaults to off and is stored only when minimal", async (t) => {
  const directory = await isolatedSettings(t);
  assert.equal(settingsForModel(MODEL, "/tmp/model", OPTIONS).cleanup.thinking, undefined);

  await writeSettings(settingsForModel(MODEL, "/tmp/model", {
    ...OPTIONS,
    cleanup: { enabled: true, includeConversationContext: false, thinking: "minimal" },
  }));
  const onDisk = JSON.parse(await readFile(join(directory, "pi-voice.json"), "utf8"));
  assert.equal(onDisk.cleanup.thinking, "minimal");
  assert.equal((await readSettings()).settings?.cleanup.thinking, "minimal");

  await writeSettings(settingsForModel(MODEL, "/tmp/model", {
    ...OPTIONS,
    cleanup: { enabled: true, includeConversationContext: false },
  }));
  assert.equal("thinking" in JSON.parse(await readFile(join(directory, "pi-voice.json"), "utf8")).cleanup, false);
});

test("an unknown thinking value reads as off", async (t) => {
  const directory = await isolatedSettings(t);
  const base = settingsForModel(MODEL, "/tmp/model", OPTIONS);
  await writeFile(join(directory, "pi-voice.json"), JSON.stringify({
    ...base,
    cleanup: { enabled: true, thinking: "high" },
  }), "utf8");
  assert.deepEqual((await readSettings()).settings?.cleanup, { enabled: true, includeConversationContext: false });
});
