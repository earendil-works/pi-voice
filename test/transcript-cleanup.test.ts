import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildCleanupRequest,
  cleanTranscript,
  conversationContext,
  createCleanupCompleter,
  DEFAULT_CLEANUP_PROMPT,
  effectiveCleanupThinking,
  lowestThinkingLevel,
  minimalThinkingLevel,
  requiresThinking,
  selectCleanupModel,
  type CleanupCompleter,
  type ThinkingCapable,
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

test("requiresThinking is true only for reasoning models that disable the off level", () => {
  assert.equal(requiresThinking({ reasoning: true, thinkingLevelMap: { off: null } }), true);
  assert.equal(requiresThinking({ reasoning: true, thinkingLevelMap: { off: "none" } }), false);
  assert.equal(requiresThinking({ reasoning: true, thinkingLevelMap: {} }), false);
  assert.equal(requiresThinking({ reasoning: true }), false);
  assert.equal(requiresThinking({ reasoning: false, thinkingLevelMap: { off: null } }), false);
});

test("a model that can run without thinking is sent no thinking level", () => {
  assert.equal(lowestThinkingLevel({ reasoning: false }), undefined);
  assert.equal(lowestThinkingLevel({ reasoning: true }), undefined);
  assert.equal(lowestThinkingLevel({ reasoning: true, thinkingLevelMap: { off: "none" } }), undefined);
});

test("a model that always thinks gets the lowest level it supports", () => {
  assert.equal(lowestThinkingLevel({ reasoning: true, thinkingLevelMap: { off: null } }), "minimal");
  assert.equal(lowestThinkingLevel({ reasoning: true, thinkingLevelMap: { off: null, minimal: null } }), "low");
  assert.equal(
    lowestThinkingLevel({ reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null, medium: "medium" } }),
    "medium",
  );
  assert.equal(
    lowestThinkingLevel({
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: "xhigh" },
    }),
    "xhigh",
  );
});

test("xhigh and max count as supported only when the model maps them", () => {
  assert.equal(
    lowestThinkingLevel({
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null },
    }),
    undefined,
  );
});

function recordingRegistry() {
  const calls: { model: unknown; options: { signal: AbortSignal; reasoning?: string } }[] = [];
  const registry = {
    streamSimple(model: ThinkingCapable, _request: unknown, options: { signal: AbortSignal; reasoning?: string }) {
      calls.push({ model, options });
      return { result: async () => ({ content: [{ type: "text", text: "ok" }] }) };
    },
  };
  return { registry, calls };
}

const REQUEST = { systemPrompt: "P", messages: [{ role: "user" as const, content: "x", timestamp: 0 }] };

test("the cleanup completer omits the thinking level for a model that can run without thinking", async () => {
  const { registry, calls } = recordingRegistry();
  const signal = new AbortController().signal;
  const completion = await createCleanupCompleter(registry)({ reasoning: true, thinkingLevelMap: { off: "none" } }, REQUEST, { signal });
  assert.equal(completion.content[0]?.text, "ok");
  assert.deepEqual(Object.keys(calls[0]!.options).sort(), ["signal"]);
  assert.equal(calls[0]!.options.signal, signal);
});

test("the cleanup completer requests the lowest level for a model that always thinks", async () => {
  const { registry, calls } = recordingRegistry();
  const signal = new AbortController().signal;
  await createCleanupCompleter(registry)({ reasoning: true, thinkingLevelMap: { off: null, minimal: null } }, REQUEST, { signal });
  assert.equal(calls[0]!.options.reasoning, "low");
});

test("the minimal level ignores whether the model can turn thinking off", () => {
  assert.equal(minimalThinkingLevel({ reasoning: false }), undefined);
  assert.equal(minimalThinkingLevel({ reasoning: true }), "minimal");
  assert.equal(minimalThinkingLevel({ reasoning: true, thinkingLevelMap: { off: "none", minimal: null } }), "low");
  assert.equal(minimalThinkingLevel({ reasoning: true, thinkingLevelMap: { off: null } }), "minimal");
});

type Reply = { error?: string; throws?: string };
const THINKS = { provider: "p", id: "m", reasoning: true };

/** A registry answering each call in turn; `levels` records the thinking level of every call. */
function scriptedRegistry(replies: Reply[]) {
  const levels: (string | undefined)[] = [];
  const registry = {
    streamSimple(_model: unknown, _request: unknown, options: { reasoning?: string }) {
      levels.push(options.reasoning);
      const reply = replies[levels.length - 1] ?? {};
      return {
        result: async () => {
          if (reply.throws) throw new Error(reply.throws);
          return reply.error
            ? { content: [], stopReason: "error", errorMessage: reply.error }
            : { content: [{ type: "text", text: "ok" }] };
        },
      };
    },
  };
  return { registry, levels };
}

const SIGNAL = { signal: new AbortController().signal };

test("a 400 when asking for no thinking is retried once at the lowest level", async () => {
  const { registry, levels } = scriptedRegistry([{ error: "400 {\"message\":\"use between_tools\"}" }]);
  const completion = await createCleanupCompleter(registry)(THINKS, REQUEST, SIGNAL);
  assert.equal(completion.content[0]?.text, "ok");
  assert.deepEqual(levels, [undefined, "minimal"]);
});

test("a 400 nested in the error body also counts, and a thrown 400 is retried", async () => {
  const nested = scriptedRegistry([{ error: '{"error":{"code":"UPSTREAM","message":"{\\"code\\":400}"}}' }]);
  await createCleanupCompleter(nested.registry)(THINKS, REQUEST, SIGNAL);
  assert.deepEqual(nested.levels, [undefined, "minimal"]);

  const thrown = scriptedRegistry([{ throws: "400: bad request" }]);
  await createCleanupCompleter(thrown.registry)(THINKS, REQUEST, SIGNAL);
  assert.deepEqual(thrown.levels, [undefined, "minimal"]);
});

test("errors other than 400 are not retried", async () => {
  const { registry, levels } = scriptedRegistry([{ error: "503 overloaded" }]);
  const completion = await createCleanupCompleter(registry)(THINKS, REQUEST, SIGNAL);
  assert.equal(completion.stopReason, "error");
  assert.deepEqual(levels, [undefined]);

  const thrown = scriptedRegistry([{ throws: "network down" }]);
  await assert.rejects(createCleanupCompleter(thrown.registry)(THINKS, REQUEST, SIGNAL), /network down/);
  assert.deepEqual(thrown.levels, [undefined]);
});

test("the retry happens only once", async () => {
  const { registry, levels } = scriptedRegistry([{ error: "400 no" }, { error: "400 still no" }]);
  const completion = await createCleanupCompleter(registry)(THINKS, REQUEST, SIGNAL);
  assert.equal(completion.errorMessage, "400 still no");
  assert.deepEqual(levels, [undefined, "minimal"]);
});

test("a model that can't think is not retried, since there is nothing lower to ask for", async () => {
  const { registry, levels } = scriptedRegistry([{ error: "400 no" }]);
  const completion = await createCleanupCompleter(registry)({ provider: "p", id: "plain", reasoning: false }, REQUEST, SIGNAL);
  assert.equal(completion.stopReason, "error");
  assert.deepEqual(levels, [undefined]);
});

test("a cancelled request is not retried", async () => {
  const controller = new AbortController();
  controller.abort();
  const { registry, levels } = scriptedRegistry([{ error: "400 no" }]);
  await createCleanupCompleter(registry)(THINKS, REQUEST, { signal: controller.signal });
  assert.deepEqual(levels, [undefined]);
});

test("a model that rejected off goes straight to minimal on later requests", async () => {
  const { registry, levels } = scriptedRegistry([{ error: "400 no" }]);
  const complete = createCleanupCompleter(registry, { rejectedOff: new Set() });
  await complete(THINKS, REQUEST, SIGNAL);
  await complete(THINKS, REQUEST, SIGNAL);
  assert.deepEqual(levels, [undefined, "minimal", "minimal"]);
});

test("minimal mode always asks for the lowest level, with no failed attempt first", async () => {
  const { registry, levels } = scriptedRegistry([]);
  await createCleanupCompleter(registry, { mode: "minimal" })(THINKS, REQUEST, SIGNAL);
  await createCleanupCompleter(registry, { mode: "minimal" })({ provider: "p", id: "plain", reasoning: false }, REQUEST, SIGNAL);
  assert.deepEqual(levels, ["minimal", undefined]);
});

test("a model that always thinks uses its lowest level in either mode", async () => {
  const always = { provider: "p", id: "always", reasoning: true, thinkingLevelMap: { off: null, minimal: null } };
  const { registry, levels } = scriptedRegistry([]);
  await createCleanupCompleter(registry)(always, REQUEST, SIGNAL);
  await createCleanupCompleter(registry, { mode: "minimal" })(always, REQUEST, SIGNAL);
  assert.deepEqual(levels, ["low", "low"]);
});

test("a model that always thinks forces minimal mode, whatever the setting", () => {
  const always = { reasoning: true, thinkingLevelMap: { off: null } };
  assert.equal(effectiveCleanupThinking(undefined, always), "minimal");
  assert.equal(effectiveCleanupThinking("off", always), "minimal");
});

test("other models keep the chosen mode, defaulting to off", () => {
  const optional = { reasoning: true, thinkingLevelMap: { off: "none" } };
  assert.equal(effectiveCleanupThinking(undefined, optional), "off");
  assert.equal(effectiveCleanupThinking("minimal", optional), "minimal");
  assert.equal(effectiveCleanupThinking("minimal", { reasoning: false }), "minimal");
  assert.equal(effectiveCleanupThinking(undefined, undefined), "off");
});
