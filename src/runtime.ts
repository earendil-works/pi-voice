import {
  rawKeyHint,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { CAPTURE_SAMPLE_RATE } from "./audio-constants.js";
import { isMacOSPermissionDenied } from "./audio-errors.js";
import { log, logStep, watchEventLoop } from "./log.js";
import { DictationController } from "./dictation-controller.js";
import { VoiceKeys } from "./keybindings.js";
import { requestReadyAfterReload, takeReadyRequest } from "./ready-handoff.js";
import type { CleanupSettings, TranscribeSettings } from "./settings.js";
import {
  cleanTranscript,
  conversationContext,
  createCleanupCompleter,
  DEFAULT_CLEANUP_PROMPT,
  selectCleanupModel,
  type CleanupOutcome,
} from "./transcript-cleanup.js";
import { displayShortcut } from "./shortcut-core.js";
import { TranscriptionService } from "./transcription-service.js";
import { VoiceActivityDetection } from "./vad.js";
import type { RecordingMeter } from "./visualizer.js";

type ActiveRecording = {
  dictation: DictationController;
  settings: TranscribeSettings;
  meter: RecordingMeter;
  /** Ends the event-loop watch held for the whole recording. */
  unwatch: () => void;
};

const COMPLETION_WIDGET_MS = 5_000;
/** Setup confirmation stays long enough to read the shortcut and follow-up command. */
const READY_WIDGET_MS = 20_000;

export type PiVoiceRuntime = {
  readonly service: TranscriptionService;
  requireConfiguredSettingsForTool(): Promise<TranscribeSettings>;
  toggleCapture(ctx: ExtensionContext): Promise<void>;
  showSettings(ctx: ExtensionCommandContext): Promise<void>;
  replayOnboarding(ctx: ExtensionCommandContext): Promise<void>;
  /** Shows Ready for setup that a reload interrupted. */
  showReadyAfterReload(ctx: ExtensionContext): Promise<void>;
  shutdown(ctx: ExtensionContext): Promise<void>;
};

function captureErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const permissionHelp = isMacOSPermissionDenied(error)
    ? " Check System Settings → Privacy & Security → Microphone for your terminal app."
    : "";
  return `Microphone capture failed: ${message}${permissionHelp}`;
}

function transcriptionErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `Local transcription failed: ${message}`;
}

export function createPiVoiceRuntime(
  pi: ExtensionAPI,
  registeredShortcut: string,
): PiVoiceRuntime {
  let recording: ActiveRecording | undefined;
  let operation: Promise<void> | undefined;
  let dictation: DictationController | undefined;
  let shuttingDown = false;
  let stopListening: (() => void) | undefined;
  let completionWidgetTimer: ReturnType<typeof setTimeout> | undefined;
  let settings: TranscribeSettings | undefined;
  let settingsLoaded = false;
  let settingsReadWarning: string | undefined;
  let settingsWarningShown = false;
  /** Set while the cleanup request is in flight; Esc aborts it and pastes the raw transcript. */
  let cleanupAbort: AbortController | undefined;
  let cleanupFallbackWarned = false;
  /** Cleanup models that rejected "thinking off"; they are asked for minimal thinking from then on. */
  const cleanupRejectedOff = new Set<string>();
  let audioModulePromise: Promise<typeof import("./audio.js")> | undefined;
  let visualizerModulePromise: Promise<typeof import("./visualizer.js")> | undefined;
  const voiceActivity = new VoiceActivityDetection();
  const transcriptionService = new TranscriptionService(undefined, (pcm, signal) => voiceActivity.scoreClip(pcm, signal));

  function loadAudio(): Promise<typeof import("./audio.js")> {
    return (audioModulePromise ??= import("./audio.js"));
  }

  function loadVisualizer(): Promise<typeof import("./visualizer.js")> {
    return (visualizerModulePromise ??= import("./visualizer.js"));
  }

  async function reportCaptureError(ctx: ExtensionContext, error: unknown): Promise<void> {
    ctx.ui.notify(captureErrorMessage(error), "error");
    if (isMacOSPermissionDenied(error)) {
      const { offerMacOSPermissionHelp } = await import("./settings-menu.js");
      await offerMacOSPermissionHelp(pi, ctx);
    }
  }

  function rememberSettings(configured: TranscribeSettings): void {
    settings = configured;
    settingsLoaded = true;
    settingsReadWarning = undefined;
  }

  async function notifyReady(ctx: ExtensionContext, shortcut: string): Promise<void> {
    // Pi binds shortcuts at extension load. The command path reloads on its
    // own; the shortcut path cannot, so say what it takes to use a new one.
    const reloadNeeded = shortcut !== registeredShortcut;
    const talk = reloadNeeded
      ? `run /reload, then ${displayShortcut(shortcut)} to talk`
      : `${displayShortcut(shortcut)} to talk`;
    const command = "/voice-settings";
    const commandDescription = "to change settings and download new models";
    const summary = `${command} ${commandDescription}`;

    // The TUI renders a success-colored widget in the meter slot so the user
    // sees where Pi Voice talks to them. RPC and print keep the plain
    // notification: RPC forwards widget lines verbatim, so theme escapes leak.
    if (ctx.mode !== "tui") {
      ctx.ui.notify(`✓ Pi Voice ready · ${talk}\n${summary}`, "info");
      return;
    }
    const { clearTranscribeWidget, showReadyStatus } = await loadVisualizer();
    showReadyStatus(ctx, {
      talk,
      help: { command, description: commandDescription },
    });
    holdCompletionWidget(ctx, clearTranscribeWidget, READY_WIDGET_MS);
  }

  async function loadSettingsOnce(): Promise<void> {
    if (settingsLoaded) return;
    const { readSettings } = await import("./settings.js");
    const result = await readSettings();
    settingsLoaded = true;
    settings = result.settings;
    settingsReadWarning = result.warning;
  }

  async function configureFirstRun(
    ctx: ExtensionContext,
  ): Promise<TranscribeSettings | undefined> {
    const { runOnboarding } = await import("./onboarding.js");
    const configured = await runOnboarding(ctx, registeredShortcut);
    if (configured) rememberSettings(configured);
    return configured;
  }

  async function configureModel(
    ctx: ExtensionContext,
    previous: TranscribeSettings,
  ): Promise<TranscribeSettings | undefined> {
    const { runModelSelection } = await import("./onboarding.js");
    const configured = await runModelSelection(ctx, {
      shortcut: previous.shortcut,
      preferredLanguages: previous.preferredLanguages,
      transcriptionLanguage: previous.transcriptionLanguage,
      chineseOutput: previous.chineseOutput,
      currentModelId: previous.model.id,
      microphone: previous.microphone,
      voiceActivityDetection: previous.voiceActivityDetection,
      longformChunking: previous.longformChunking,
      transcribeFileExposure: previous.transcribeFileExposure,
      cleanup: previous.cleanup,
      postActivation: "advance",
    });
    if (configured) rememberSettings(configured);
    return configured;
  }

  // `setUp`: setup ran and finished; the caller shows Ready since only it knows if a reload follows.
  async function ensureSettings(
    ctx: ExtensionContext,
  ): Promise<{ configured?: TranscribeSettings; setUp: boolean; completedFirstRun: boolean }> {
    await loadSettingsOnce();
    if (settingsReadWarning && !settingsWarningShown) {
      settingsWarningShown = true;
      ctx.ui.notify(settingsReadWarning, "warning");
    }

    if (settings && existsSync(settings.model.path)) {
      return { configured: settings, setUp: false, completedFirstRun: false };
    }

    const previous = settings;
    if (settings) {
      ctx.ui.notify(
        `Configured model file is missing: ${settings.model.path}. Choose a model again; nothing will be downloaded without confirmation.`,
        "warning",
      );
      settings = undefined;
    }

    const configured = previous
      ? await configureModel(ctx, previous)
      : await configureFirstRun(ctx);
    return {
      configured,
      setUp: configured !== undefined,
      completedFirstRun: previous === undefined && configured !== undefined,
    };
  }

  async function requireConfiguredSettingsForTool(): Promise<TranscribeSettings> {
    await loadSettingsOnce();
    if (settingsReadWarning && !settings) {
      throw new Error(
        `${settingsReadWarning} Ask the user to run /voice-settings in Pi's interactive TUI to configure a local model, then retry transcribe_file.`,
      );
    }
    if (!settings) {
      throw new Error(
        "Pi Voice is not configured. Ask the user to run /voice-settings in Pi's interactive TUI once to choose and download a local model, then retry transcribe_file.",
      );
    }
    if (!existsSync(settings.model.path)) {
      throw new Error(
        `The configured transcription model is missing: ${settings.model.path}. Ask the user to run /voice-settings and choose a model again, then retry transcribe_file.`,
      );
    }
    return settings;
  }

  function listenForKeys(ctx: ExtensionContext): void {
    stopListening?.();
    if (!ctx.hasUI) return;
    // No pane here to receive an injected manager; pi's global is the same one.
    const keys = new VoiceKeys(getKeybindings());
    stopListening = ctx.ui.onTerminalInput((data) => {
      if (recording && keys.matches(data, "voice.dictation.stop")) {
        void runExclusive(ctx, () => stopAndTranscribe(ctx));
        return { consume: true };
      }
      if (!keys.matches(data, "voice.dictation.cancel")) return;
      if (recording) {
        void runExclusive(ctx, () => cancelRecording(ctx));
        return { consume: true };
      }
      if (cleanupAbort) {
        cleanupAbort.abort();
        return { consume: true };
      }
      if (dictation?.state.phase === "transcribing") {
        void dictation.cancel();
        ctx.ui.notify("Transcription cancelled", "info");
        return { consume: true };
      }
      if (dictation?.state.phase === "cancelling") return { consume: true };
    });
  }

  function clearKeyListener(): void {
    stopListening?.();
    stopListening = undefined;
  }

  function cancelCompletionWidgetTimer(): void {
    if (completionWidgetTimer) clearTimeout(completionWidgetTimer);
    completionWidgetTimer = undefined;
  }

  async function dismissCompletionWidget(ctx: ExtensionContext): Promise<void> {
    if (!completionWidgetTimer) return;
    cancelCompletionWidgetTimer();
    const { clearTranscribeWidget } = await loadVisualizer();
    clearTranscribeWidget(ctx);
  }

  function holdCompletionWidget(
    ctx: ExtensionContext,
    clearTranscribeWidget: (ctx: ExtensionContext) => void,
    durationMs = COMPLETION_WIDGET_MS,
  ): void {
    cancelCompletionWidgetTimer();
    const timer = setTimeout(() => {
      if (completionWidgetTimer !== timer) return;
      completionWidgetTimer = undefined;
      clearTranscribeWidget(ctx);
    }, durationMs);
    completionWidgetTimer = timer;
  }

  async function cancelRecording(ctx: ExtensionContext): Promise<void> {
    const active = recording;
    if (!active) return;
    recording = undefined;
    active.meter.stop();
    active.unwatch();
    await active.dictation.dispose();
    if (dictation === active.dictation) dictation = undefined;
    clearKeyListener();
    if (!shuttingDown) ctx.ui.notify("Recording discarded", "info");
  }

  async function reportDictationError(ctx: ExtensionContext, controller: DictationController): Promise<void> {
    const state = controller.state;
    if (state.phase !== "error" || shuttingDown) return;
    if (state.stage === "capture") await reportCaptureError(ctx, state.cause);
    else ctx.ui.notify(transcriptionErrorMessage(state.cause), "error");
  }

  /** Runs the optional cleanup pass; any outcome other than "cleaned" leaves the raw text to paste. */
  async function cleanUpDictation(
    ctx: ExtensionContext,
    cleanup: CleanupSettings,
    raw: string,
  ): Promise<CleanupOutcome> {
    const { model, fellBack } = selectCleanupModel(cleanup.model, ctx.modelRegistry.getAvailable(), ctx.model);
    if (fellBack && !cleanupFallbackWarned) {
      cleanupFallbackWarned = true;
      ctx.ui.notify("The cleanup model is no longer available; using the session model", "warning");
    }
    if (!model) return { status: "skipped", reason: "error", message: "no model available" };
    const context = cleanup.includeConversationContext
      ? conversationContext(ctx.sessionManager.getBranch())
      : undefined;
    cleanupAbort = new AbortController();
    try {
      return await cleanTranscript({
        model,
        prompt: cleanup.prompt ?? DEFAULT_CLEANUP_PROMPT,
        transcript: raw,
        context: context || undefined,
        folder: basename(ctx.cwd),
        complete: createCleanupCompleter(ctx.modelRegistry, { mode: cleanup.thinking ?? "off", rejectedOff: cleanupRejectedOff }),
        signal: cleanupAbort.signal,
      });
    } finally {
      cleanupAbort = undefined;
    }
  }

  async function stopAndTranscribe(ctx: ExtensionContext): Promise<void> {
    const {
      clearTranscribeWidget,
      formatTranscriptionSummary,
      showTranscribeStatus,
    } = await loadVisualizer();
    const active = recording!;
    recording = undefined;
    active.meter.stop({ clearWidget: false });
    const cancelKeys = new VoiceKeys(getKeybindings()).keyText("voice.dictation.cancel");
    showTranscribeStatus(ctx, "Transcribing…", { cancelKeys });
    let keepCompletionVisible = false;
    try {
      const result = await active.dictation.stop();
      if (shuttingDown) return;
      if (result?.warning) ctx.ui.notify(result.warning, "warning");
      if (!result) {
        await reportDictationError(ctx, active.dictation);
      } else if (result.text) {
        let text = result.text;
        let summary = formatTranscriptionSummary(result.speechSeconds, result.transcribeSeconds);
        const cleanup = active.settings.cleanup;
        if (cleanup.enabled) {
          logStep("cleaning up", `${result.text.length} characters`);
          log.debug(`raw transcript: ${result.text}`);
          showTranscribeStatus(ctx, "Cleaning up…", { cancelKeys });
          const started = performance.now();
          const outcome = await cleanUpDictation(ctx, cleanup, result.text);
          if (shuttingDown) return;
          if (outcome.status === "cleaned") {
            text = outcome.text;
            summary += ` · ${((performance.now() - started) / 1000).toFixed(1)}s cleanup`;
          } else {
            summary += " · cleanup skipped";
            if (outcome.reason !== "cancelled") {
              ctx.ui.notify(`Cleanup failed (${outcome.message}); pasted raw transcript`, "warning");
            }
          }
        }
        ctx.ui.pasteToEditor(text);
        showTranscribeStatus(ctx, summary);
        keepCompletionVisible = true;
        if (result.interruption) {
          ctx.ui.notify(
            `The microphone stopped after ${result.speechSeconds.toFixed(1)}s (${result.interruption.message}); transcribed the audio up to then.`,
            "warning",
          );
        }
        if (result.droppedFrames) {
          ctx.ui.notify(`${(result.droppedFrames / CAPTURE_SAMPLE_RATE).toFixed(2)}s of audio was lost during recording`, "warning");
        }
      } else {
        const stopped = result.interruption ? ` before the microphone stopped (${result.interruption.message})` : "";
        ctx.ui.notify(`No speech detected in ${result.speechSeconds.toFixed(1)}s of audio${stopped}`, "warning");
      }
    } finally {
      active.unwatch();
      await active.dictation.dispose();
      if (dictation === active.dictation) dictation = undefined;
      clearKeyListener();
      if (keepCompletionVisible) holdCompletionWidget(ctx, clearTranscribeWidget);
      else clearTranscribeWidget(ctx);
    }
  }

  async function startRecording(
    ctx: ExtensionContext,
    configured: TranscribeSettings,
  ): Promise<void> {
    logStep("loading audio module");
    const { microphonePermission, openMicrophone } = await loadAudio();
    if (process.platform === "darwin") {
      if (microphonePermission() === "denied") {
        const openSettings = await ctx.ui.confirm(
          "Microphone access",
          "Microphone access is denied in System Settings. Open Privacy & Security → Microphone settings?",
        );
        if (openSettings) {
          const { openMacOSMicrophoneSettings } = await import("./settings-menu.js");
          await openMacOSMicrophoneSettings(pi, ctx);
        }
        return;
      }
    }
    const { RecordingMeter } = await loadVisualizer();
    if (shuttingDown) return;
    const meter = new RecordingMeter();
    const controller = new DictationController(transcriptionService, {
      openCapture: openMicrophone,
      onAudio: (chunk) => meter.push(chunk),
      onChange: updateMeter,
      createSpeechFilter: (settings, onSpeech) => voiceActivity.createFilter(settings, onSpeech),
    });
    function updateMeter(): void {
      meter.update({ modelState: controller.modelState, microphoneStopped: controller.interruption !== undefined });
    }
    dictation = controller;
    try {
      // Paint startup feedback before the synchronous device lookup.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (shuttingDown) return;
      await controller.start(configured);
      if (controller.state.phase !== "listening") {
        await reportDictationError(ctx, controller);
        return;
      }
      const keys = new VoiceKeys(getKeybindings());
      const stopKeys = [...keys.keys("voice.dictation.stop"), registeredShortcut].join("/");
      meter.start(
        ctx,
        `${rawKeyHint(stopKeys, "to transcribe")}  ${keys.hint("voice.dictation.cancel", "to discard")}`,
      );
      updateMeter();
      recording = { dictation: controller, settings: configured, meter, unwatch: watchEventLoop() };
      listenForKeys(ctx);
    } catch (error) {
      recording?.unwatch();
      recording = undefined;
      meter.stop();
      clearKeyListener();
      ctx.ui.notify(`Recording failed to start: ${error instanceof Error ? error.message : String(error)}`, "error");
    } finally {
      if (recording?.dictation !== controller) {
        await controller.dispose();
        if (dictation === controller) dictation = undefined;
      }
    }
  }

  async function toggleCaptureTask(ctx: ExtensionContext): Promise<void> {
    if (shuttingDown) return;
    // A fresh action replaces the transient completion in the shared meter slot.
    cancelCompletionWidgetTimer();
    if (recording) {
      await stopAndTranscribe(ctx);
      return;
    }

    // First-press module loading and microphone initialization take a
    // noticeable moment; show feedback until the recording meter takes over.
    // Static text on the shared widget slot: an animated spinner repaints every
    // frame, and the meter replaces plain lines without a component swap.
    const { clearTranscribeWidget, showTranscribeStatus } = await loadVisualizer();
    logStep("loading settings");
    await loadSettingsOnce();
    if (settings && existsSync(settings.model.path)) {
      showTranscribeStatus(ctx, "Starting microphone…");
    } else {
      // Setup panes replace only the editor, so a status line set here or by
      // the first-press handler in index.ts would sit above every setup step.
      clearTranscribeWidget(ctx);
    }

    const { configured, setUp, completedFirstRun } = await ensureSettings(ctx);
    if (configured && setUp) await notifyReady(ctx, configured.shortcut);
    if (configured && !completedFirstRun) await startRecording(ctx, configured);
    // The meter shares the widget slot and has replaced the spinner when
    // recording began; clear the spinner only when recording never started.
    // A finished first-run setup leaves the Ready widget in that slot with a
    // hold timer armed, so leave that one alone.
    if (!recording && !completionWidgetTimer) clearTranscribeWidget(ctx);
  }

  function runExclusive(
    ctx: ExtensionContext,
    task: () => Promise<void>,
  ): Promise<void> {
    if (operation) {
      ctx.ui.notify("A Pi Voice operation is already in progress", "warning");
      return operation;
    }

    const nextOperation = task().finally(() => {
      if (operation === nextOperation) operation = undefined;
    });
    operation = nextOperation;
    return nextOperation;
  }

  async function toggleCapture(ctx: ExtensionContext): Promise<void> {
    await runExclusive(ctx, () => toggleCaptureTask(ctx));
  }

  async function showSettings(ctx: ExtensionCommandContext): Promise<void> {
    await dismissCompletionWidget(ctx);
    if (recording) {
      ctx.ui.notify(
        "Stop recording before opening settings",
        "warning",
      );
      return;
    }

    let reload = false;
    let readyShortcut: string | undefined;
    await runExclusive(ctx, async () => {
      const { configured, setUp } = await ensureSettings(ctx);
      if (!configured) return;
      if (setUp) {
        // First-run setup ends on its Ready message rather than falling
        // straight through into the regular settings menu.
        reload = configured.shortcut !== registeredShortcut;
        if (reload) readyShortcut = configured.shortcut;
        else await notifyReady(ctx, configured.shortcut);
        return;
      }
      const { showSettingsMenu } = await import("./settings-menu.js");
      reload = await showSettingsMenu(pi, ctx, configured, registeredShortcut);
    });
    if (reload) await reloadForShortcut(ctx, readyShortcut);
  }

  // Reload clears widgets, so Ready after setup is shown by the next instance.
  async function reloadForShortcut(
    ctx: ExtensionCommandContext,
    readyShortcut: string | undefined,
  ): Promise<void> {
    if (readyShortcut) requestReadyAfterReload();
    await ctx.reload();
    // Unclaimed means Pi declined the reload (e.g. mid-response): show Ready with the /reload hint.
    if (takeReadyRequest() && readyShortcut && !shuttingDown) {
      await notifyReady(ctx, readyShortcut);
    }
  }

  async function replayOnboarding(ctx: ExtensionCommandContext): Promise<void> {
    await dismissCompletionWidget(ctx);
    if (recording) {
      ctx.ui.notify(
        "Stop recording before replaying onboarding",
        "warning",
      );
      return;
    }

    let readyShortcut: string | undefined;
    await runExclusive(ctx, async () => {
      await loadSettingsOnce();
      const { runOnboarding } = await import("./onboarding.js");
      const configured = await runOnboarding(
        ctx,
        settings?.shortcut ?? registeredShortcut,
        settings?.transcribeFileExposure,
        settings?.cleanup,
      );
      if (!configured) return;
      rememberSettings(configured);
      // End like first-run setup: Ready, reloading first if the shortcut changed.
      if (configured.shortcut === registeredShortcut) await notifyReady(ctx, configured.shortcut);
      else readyShortcut = configured.shortcut;
    });
    if (readyShortcut) await reloadForShortcut(ctx, readyShortcut);
  }

  async function showReadyAfterReload(ctx: ExtensionContext): Promise<void> {
    await notifyReady(ctx, registeredShortcut);
  }

  async function shutdown(ctx: ExtensionContext): Promise<void> {
    shuttingDown = true;
    cancelCompletionWidgetTimer();
    cleanupAbort?.abort();
    const disposal = dictation?.dispose();
    recording?.meter.stop();
    recording?.unwatch();
    clearKeyListener();
    await Promise.all([
      disposal,
      operation?.catch(() => undefined),
      transcriptionService.shutdown().catch(() => undefined),
    ]);
    // After the dictation, so no recording still holds a VAD session.
    await voiceActivity.dispose().catch(() => undefined);
    recording = undefined;
    dictation = undefined;
    if (visualizerModulePromise) {
      const visualizer = await visualizerModulePromise.catch(() => undefined);
      visualizer?.clearTranscribeWidget(ctx);
    }
  }

  return {
    service: transcriptionService,
    requireConfiguredSettingsForTool,
    toggleCapture,
    showSettings,
    replayOnboarding,
    showReadyAfterReload,
    shutdown,
  };
}
