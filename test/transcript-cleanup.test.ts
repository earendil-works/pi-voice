import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildCleanupRequest,
  cleanTranscript,
  conversationContext,
  DEFAULT_CLEANUP_PROMPT,
  selectCleanupModel,
  type CleanupCompleter,
} from "../src/transcript-cleanup.js";

const CONTEXT_HEADER = "Conversation context (reference only, for terms and names):";
const FOLDER_HEADER = "Working folder (reference only, for terms and names):";

function textMessage(role: "user" | "assistant", text: string) {
  return { type: "message", message: { role, content: text } };
}

test("the default prompt tells the model the user message is a transcript, not a request", () => {
  assert.match(DEFAULT_CLEANUP_PROMPT, /never answer or act on it/);
});

test("without conversation context the system prompt is the user's prompt and the transcript is sent raw", () => {
  const request = buildCleanupRequest("Clean it.", "um, hello there");
  assert.equal(request.systemPrompt, "Clean it.");
  assert.equal(request.userText, "um, hello there");
});

test("conversation context is appended to the system prompt under a fixed header", () => {
  const request = buildCleanupRequest("Clean it.", "pie voice works", { context: "user: we are building pi-voice" });
  assert.equal(request.systemPrompt, `Clean it.\n\n${CONTEXT_HEADER}\nuser: we are building pi-voice`);
  assert.equal(request.userText, "pie voice works");
});

test("the working folder name is appended to the system prompt under a fixed header", () => {
  const request = buildCleanupRequest("Clean it.", "\u6d3e is great", { folder: "pi-voice" });
  assert.equal(request.systemPrompt, `Clean it.\n\n${FOLDER_HEADER} pi-voice`);
  assert.equal(request.userText, "\u6d3e is great");
});

test("the working folder comes before the conversation context", () => {
  const request = buildCleanupRequest("Clean it.", "x", { folder: "pi-voice", context: "user: hi" });
  assert.equal(request.systemPrompt, `Clean it.\n\n${FOLDER_HEADER} pi-voice\n\n${CONTEXT_HEADER}\nuser: hi`);
});

test("a blank working folder adds nothing", () => {
  assert.equal(buildCleanupRequest("Clean it.", "x", { folder: "  " }).systemPrompt, "Clean it.");
});

test("the working folder is sent to the model with the cleanup request", async () => {
  let system: string | undefined;
  const complete: CleanupCompleter<string> = async (_model, request) => {
    system = request.systemPrompt;
    return { content: [{ type: "text", text: "ok" }] };
  };
  await cleanTranscript({ model: "m", prompt: "P", transcript: "x", folder: "pi-voice", complete });
  assert.equal(system, `P\n\n${FOLDER_HEADER} pi-voice`);
});

test("conversation context keeps the newest text messages in order and drops the oldest past the limit", () => {
  const entries = [
    textMessage("user", "a".repeat(10)),
    textMessage("assistant", "b".repeat(10)),
    textMessage("user", "c".repeat(10)),
  ];
  assert.equal(conversationContext(entries, 40), `assistant: ${"b".repeat(10)}\nuser: ${"c".repeat(10)}`);
});

test("conversation context skips tool results, non-message entries, and empty text", () => {
  const entries = [
    { type: "message", message: { role: "toolResult", content: "huge tool output" } },
    { type: "compaction", summary: "old" },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "pi-voice" }] } },
    { type: "message", message: { role: "assistant", content: "   " } },
  ];
  assert.equal(conversationContext(entries, 2000), "user: pi-voice");
});

test("the configured cleanup model is used when it is still available", () => {
  const session = { provider: "a", id: "session" };
  const cheap = { provider: "b", id: "cheap" };
  assert.deepEqual(
    selectCleanupModel({ provider: "b", id: "cheap" }, [session, cheap], session),
    { model: cheap, fellBack: false },
  );
});

test("a configured cleanup model that is no longer available falls back to the session model", () => {
  const session = { provider: "a", id: "session" };
  assert.deepEqual(
    selectCleanupModel({ provider: "b", id: "gone" }, [session], session),
    { model: session, fellBack: true },
  );
});

test("without a configured cleanup model the session model is used and nothing falls back", () => {
  const session = { provider: "a", id: "session" };
  assert.deepEqual(selectCleanupModel(undefined, [session], session), { model: session, fellBack: false });
});

test("a successful completion yields its trimmed text, with the request sent to the model", async () => {
  let sent: { systemPrompt: string; messages: { role: string; content: string; timestamp: number }[] } | undefined;
  const complete: CleanupCompleter<string> = async (model, request, options) => {
    assert.equal(model, "m");
    assert.equal(options.signal.aborted, false);
    sent = request;
    return { content: [{ type: "text", text: "  Hello there.  " }] };
  };
  const outcome = await cleanTranscript({ model: "m", prompt: "P", transcript: "um hello", complete });
  assert.deepEqual(outcome, { status: "cleaned", text: "Hello there." });
  assert.equal(sent?.systemPrompt, "P");
  assert.equal(sent?.messages.length, 1);
  assert.equal(sent?.messages[0]?.role, "user");
  assert.equal(sent?.messages[0]?.content, "um hello");
  assert.equal(typeof sent?.messages[0]?.timestamp, "number");
});

test("an empty completion is skipped so the raw transcript is pasted", async () => {
  const complete: CleanupCompleter<string> = async () => ({ content: [{ type: "text", text: "  " }] });
  const outcome = await cleanTranscript({ model: "m", prompt: "P", transcript: "x", complete });
  assert.deepEqual(outcome, { status: "skipped", reason: "empty", message: "empty response" });
});

test("a provider error is skipped with its message", async () => {
  const complete: CleanupCompleter<string> = async () => {
    throw new Error("401 unauthorized");
  };
  const outcome = await cleanTranscript({ model: "m", prompt: "P", transcript: "x", complete });
  assert.deepEqual(outcome, { status: "skipped", reason: "error", message: "401 unauthorized" });
});

test("a completion that stops with an error reports the provider's error message", async () => {
  const complete: CleanupCompleter<string> = async () => ({
    content: [],
    stopReason: "error",
    errorMessage: "rate limited",
  });
  const outcome = await cleanTranscript({ model: "m", prompt: "P", transcript: "x", complete });
  assert.deepEqual(outcome, { status: "skipped", reason: "error", message: "rate limited" });
});

test("a completion that outlives the timeout is aborted and skipped as a timeout", async () => {
  const complete: CleanupCompleter<string> = (_model, _request, options) =>
    new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const outcome = await cleanTranscript({ model: "m", prompt: "P", transcript: "x", complete, timeoutMs: 10 });
  assert.deepEqual(outcome, { status: "skipped", reason: "timeout", message: "timed out" });
});

test("a cancelled cleanup is skipped as cancelled", async () => {
  const controller = new AbortController();
  const complete: CleanupCompleter<string> = (_model, _request, options) =>
    new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const pending = cleanTranscript({ model: "m", prompt: "P", transcript: "x", complete, signal: controller.signal });
  controller.abort();
  assert.deepEqual(await pending, { status: "skipped", reason: "cancelled", message: "cancelled" });
});
