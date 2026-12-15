import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { downloadCatalogModel, pendingDownloads } from "./models.js";
import { microphonePermission, type Permission } from "./audio.js";
import { displayLanguage, getCatalogModel, LANGUAGE_DETECTION_MODEL } from "./catalog.js";
import { autoLanguagePolicy } from "./language-detection-policy.js";
import { chineseOutputSummary, isChineseLanguage } from "./chinese.js";
import {
  chooseLanguages,
  createTranscriptionLanguagePicker,
  transcriptionLanguageSummary,
} from "./model-picker.js";
import {
  chooseMicrophone,
  microphonesEqual,
  microphoneSummary,
} from "./microphone-picker.js";
import { runModelSelection } from "./onboarding.js";
import {
  settingsWithPreferredLanguages,
  writeSettings,
  type ChineseOutput,
  type CleanupSettings,
  type MicrophoneSetting,
  type TranscribeSettings,
  type TranscriptionLanguage,
} from "./settings.js";
import { displayShortcut } from "./shortcut-core.js";
import {
  DEFAULT_CLEANUP_PROMPT,
  effectiveCleanupThinking,
  requiresThinking,
  selectCleanupModel,
  type CleanupThinking,
} from "./transcript-cleanup.js";
import { createShortcutPicker } from "./shortcuts.js";
import {
  padToWidth,
  SingleSelectPicker,
  type SingleSelectChoice,
} from "./ui-components.js";

const MACOS_MICROPHONE_SETTINGS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";
const SETTINGS_LABEL_WIDTH = 25;
// Text padding (2), cursor gutter (2), label column, and its gap (2).
const SETTINGS_ROW_OVERHEAD = SETTINGS_LABEL_WIDTH + 6;

type SettingsAction =
  | "preferred-languages"
  | "model"
  | "transcription-language"
  | "chinese-output"
  | "cleanup"
  | "microphone"
  | "shortcut";

type CleanupAction = "enabled" | "model" | "thinking" | "prompt" | "reset-prompt" | "context";

type SettingsHomeChoice = SingleSelectChoice<SettingsAction> & {
  summary: string;
  /** Render the summary in the error color. */
  alert?: boolean;
};

function preferredLanguagesSummary(languages: readonly string[]): string {
  const names = languages.map(displayLanguage);
  const visible = names.slice(0, 3).join(", ");
  return names.length > 3 ? `${visible} +${names.length - 3}` : visible;
}

function languagesEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.join("\0") === right.join("\0");
}

async function saveUpdatedSettings(
  ctx: ExtensionContext,
  configured: TranscribeSettings,
  updated: TranscribeSettings,
  successMessage?: string,
): Promise<boolean> {
  try {
    await writeSettings(updated);
    Object.assign(configured, updated);
    if (successMessage) ctx.ui.notify(successMessage, "info");
    return true;
  } catch (error) {
    ctx.ui.notify(
      `Could not save settings: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
    return false;
  }
}

let detectorDownload: Promise<void> | undefined;

/**
 * Fetch the language detector in the background; until it lands, Auto detect
 * transcribes as `fallback`.
 */
function downloadLanguageDetector(ctx: ExtensionContext, fallback: string): void {
  if (detectorDownload) return;
  ctx.ui.notify("Downloading language detector…", "info");
  detectorDownload = downloadCatalogModel(LANGUAGE_DETECTION_MODEL)
    .then(
      () => ctx.ui.notify("Language detector downloaded. Auto detect is ready.", "info"),
      (error: unknown) => ctx.ui.notify(
        `Couldn't download the language detector (${error instanceof Error ? error.message : String(error)}). ` +
        `Auto detect will use ${displayLanguage(fallback)} until it's downloaded. ` +
        "Choose Auto detect again to retry the download.",
        "error",
      ),
    )
    .catch(() => undefined) // The session may be gone by the time it settles.
    .finally(() => { detectorDownload = undefined; });
}

function cleanupSummary(cleanup: CleanupSettings): string {
  if (!cleanup.enabled) return "Off";
  return cleanup.model ? `On · ${cleanup.model.id}` : "On · session model";
}

function cleanupChoices(
  cleanup: CleanupSettings,
  thinking: { mode: CleanupThinking; locked: boolean },
): SingleSelectChoice<CleanupAction>[] {
  return [
    {
      value: "enabled",
      label: `Enabled  ${cleanup.enabled ? "on" : "off"}`,
      description: "Run each dictation through the cleanup model before pasting",
    },
    {
      value: "model",
      label: `Model  ${cleanup.model ? cleanup.model.id : "session model"}`,
      description: "Model used for cleanup, or the session model",
    },
    {
      value: "thinking",
      label: `Thinking  ${thinking.mode}`,
      description: thinking.locked ? "This model always thinks" : "No thinking, or the lowest level",
    },
    {
      value: "prompt",
      label: `Prompt  ${cleanup.prompt === undefined ? "default" : "custom"}`,
      description: "Instructions the cleanup model follows",
    },
    {
      value: "reset-prompt",
      label: "Reset prompt",
      description: "Go back to the built-in cleanup prompt",
    },
    {
      value: "context",
      label: `Conversation context  ${cleanup.includeConversationContext ? "on" : "off"}`,
      description: "Send recent conversation so names and terms are spelled right",
    },
  ];
}

function settingsHomeChoices(
  configured: TranscribeSettings,
  permission: Permission,
): SettingsHomeChoice[] {
  const model = getCatalogModel(configured.model.id)!;
  const choices: SettingsHomeChoice[] = [
    {
      value: "preferred-languages",
      label: "Preferred languages",
      summary: preferredLanguagesSummary(configured.preferredLanguages),
      description: "Languages you speak, used to rank and recommend transcription models",
    },
    {
      value: "model",
      label: "Model",
      summary: model.name,
      description: "Switch between downloaded models, or download a new one",
    },
    {
      value: "transcription-language",
      label: "Transcription language",
      summary: transcriptionLanguageSummary(configured.transcriptionLanguage, model),
      description: "Language expected in recordings, or automatic detection when supported",
    },
  ];

  if (
    isChineseLanguage(configured.transcriptionLanguage) ||
    configured.preferredLanguages.some(isChineseLanguage)
  ) {
    choices.push({
      value: "chinese-output",
      label: "Chinese output",
      summary: chineseOutputSummary(configured.chineseOutput),
      description: "Character style used for Chinese transcripts",
    });
  }

  choices.push(
    {
      value: "cleanup",
      label: "Cleanup",
      summary: cleanupSummary(configured.cleanup),
      description: "Tidy dictated text with a model: remove filler words and fix punctuation",
    },
    {
      value: "microphone",
      label: "Microphone",
      // A permission problem replaces the device summary so it is visible
      // from the home screen; selecting the row then goes straight to the
      // System Settings fix.
      ...(permission === "denied" && process.platform === "darwin"
        ? {
            summary: "✗ Access denied",
            alert: true,
            description: "Grant microphone access to the terminal application running Pi",
          }
        : {
            summary: microphoneSummary(configured.microphone),
            description: "Input device used for dictation",
          }),
    },
    {
      value: "shortcut",
      label: "Shortcut",
      summary: displayShortcut(configured.shortcut),
      description: "Terminal shortcut that starts and stops microphone dictation",
    },
  );

  return choices;
}

async function showSettingsHome(
  ctx: ExtensionContext,
  configured: TranscribeSettings,
  permission: Permission,
): Promise<SettingsAction | undefined> {
  return ctx.ui.custom<SettingsAction | undefined>((tui, theme, keybindings, done) => {
    const choices = settingsHomeChoices(configured, permission);
    const rows = new Map(choices.map((choice) => [choice.value, choice]));
    return new SingleSelectPicker(
      tui,
      theme,
      keybindings,
      choices,
      undefined,
      {
        title: "Pi Voice settings",
        cancelLabel: "close",
        renderLabel: (choice, active, width) => {
          const row = rows.get(choice.value);
          const labelText = padToWidth(choice.label, SETTINGS_LABEL_WIDTH);
          const label = active ? theme.fg("accent", labelText) : labelText;
          // Long summaries (language lists, microphone names) truncate so
          // they never wrap the row and break the column layout.
          const summary = truncateToWidth(
            row?.summary ?? "",
            Math.max(12, width - SETTINGS_ROW_OVERHEAD),
            "…",
          );
          const value = row?.alert
            ? theme.fg("error", summary)
            : theme.fg("dim", summary);
          return `${label}  ${value}`;
        },
      },
      done,
    );
  });
}

async function chooseChineseOutput(
  ctx: ExtensionContext,
  current: ChineseOutput,
): Promise<ChineseOutput | undefined> {
  const choices: SingleSelectChoice<ChineseOutput>[] = [
    {
      value: "simplified",
      label: "Simplified",
      description: "Convert Chinese transcripts to simplified characters",
    },
    {
      value: "traditional-taiwan",
      label: "Traditional (Taiwan)",
      description: "Use traditional characters and Taiwan conventions",
    },
    {
      value: "traditional-hong-kong",
      label: "Traditional (Hong Kong)",
      description: "Use traditional characters and Hong Kong conventions",
    },
  ];
  return ctx.ui.custom<ChineseOutput | undefined>((tui, theme, keybindings, done) =>
    new SingleSelectPicker(
      tui,
      theme,
      keybindings,
      choices,
      current,
      { title: "Choose Chinese output", cancelLabel: "back" },
      done,
    ),
  );
}

async function chooseTranscriptionLanguage(
  ctx: ExtensionContext,
  configured: TranscribeSettings,
): Promise<TranscriptionLanguage | undefined> {
  const model = getCatalogModel(configured.model.id)!;
  return ctx.ui.custom<TranscriptionLanguage | undefined>(
    (tui, theme, keybindings, done) =>
      createTranscriptionLanguagePicker(
        tui,
        theme,
        keybindings,
        model,
        configured.transcriptionLanguage,
        configured.preferredLanguages,
        done,
      ),
  );
}

async function chooseShortcut(
  ctx: ExtensionContext,
  current: string,
): Promise<string | undefined> {
  return ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) =>
    createShortcutPicker(tui, theme, keybindings, current, done),
  );
}

export async function openMacOSMicrophoneSettings(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<void> {
  if (process.platform !== "darwin") return;
  const result = await pi.exec("open", [MACOS_MICROPHONE_SETTINGS_URL]);
  if (result.code === 0) {
    ctx.ui.notify(
      "Enable microphone access for your terminal app, then return to Pi and try recording. A terminal restart may be required.",
      "info",
    );
  } else {
    ctx.ui.notify(
      "Could not open System Settings. Open Privacy & Security → Microphone manually.",
      "error",
    );
  }
}

export async function offerMacOSPermissionHelp(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Promise<void> {
  if (process.platform !== "darwin") return;
  const openSettings = await ctx.ui.confirm(
    "Microphone access",
    "Microphone capture failed. Open macOS Privacy & Security → Microphone settings?",
  );
  if (openSettings) await openMacOSMicrophoneSettings(pi, ctx);
}

async function chooseCleanupModel(
  ctx: ExtensionContext,
  current: CleanupSettings["model"],
): Promise<CleanupSettings["model"] | "session" | undefined> {
  const SESSION = "session";
  const available = ctx.modelRegistry.getAvailable();
  const keyOf = (provider: string, id: string) => `${provider}/${id}`;
  const choices: SingleSelectChoice<string>[] = [
    {
      value: SESSION,
      label: "Use session model",
      description: "Follow the model the session is using",
    },
    ...available.map((model) => ({
      value: keyOf(model.provider, model.id),
      label: `${model.name ?? model.id}${requiresThinking(model) ? "  (thinking)" : ""}`,
      description: requiresThinking(model)
        ? `${keyOf(model.provider, model.id)} · always thinks, may be slower`
        : keyOf(model.provider, model.id),
    })),
  ];
  const selected = await ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) =>
    new SingleSelectPicker(
      tui,
      theme,
      keybindings,
      choices,
      current ? keyOf(current.provider, current.id) : SESSION,
      { title: "Cleanup model", cancelLabel: "back" },
      done,
    ),
  );
  if (selected === undefined) return undefined;
  if (selected === SESSION) return SESSION;
  const chosen = available.find((model) => keyOf(model.provider, model.id) === selected);
  return chosen ? { provider: chosen.provider, id: chosen.id } : undefined;
}

/** Cleanup has its own sub-menu; each row saves on its own. */
async function editCleanup(ctx: ExtensionContext, configured: TranscribeSettings): Promise<void> {
  while (true) {
    const cleanup = configured.cleanup;
    // Same model the runtime would use, so the row matches what a dictation does.
    const model = selectCleanupModel(cleanup.model, ctx.modelRegistry.getAvailable(), ctx.model).model;
    const thinking = {
      mode: effectiveCleanupThinking(cleanup.thinking, model),
      locked: model !== undefined && requiresThinking(model),
    };
    const action = await ctx.ui.custom<CleanupAction | undefined>((tui, theme, keybindings, done) =>
      new SingleSelectPicker(
        tui,
        theme,
        keybindings,
        cleanupChoices(cleanup, thinking),
        undefined,
        { title: "Transcript cleanup", cancelLabel: "back" },
        done,
      ),
    );
    if (!action) return;

    if (action === "enabled") {
      const enabled = !cleanup.enabled;
      await saveCleanup(ctx, configured, { ...cleanup, enabled }, `Transcript cleanup ${enabled ? "on" : "off"}`);
    } else if (action === "model") {
      const model = await chooseCleanupModel(ctx, cleanup.model);
      if (model === undefined) continue;
      const next = model === "session" ? undefined : model;
      await saveCleanup(ctx, configured, { ...withoutKey(cleanup, "model"), ...(next ? { model: next } : {}) }, "Cleanup model saved");
    } else if (action === "thinking") {
      if (thinking.locked) {
        ctx.ui.notify("This model always thinks, so cleanup uses its lowest level", "info");
        continue;
      }
      const minimal = cleanup.thinking !== "minimal";
      await saveCleanup(
        ctx,
        configured,
        minimal ? { ...cleanup, thinking: "minimal" } : withoutKey(cleanup, "thinking"),
        `Cleanup thinking ${minimal ? "minimal" : "off"}`,
      );
    } else if (action === "prompt") {
      const edited = await ctx.ui.editor("Cleanup prompt", cleanup.prompt ?? DEFAULT_CLEANUP_PROMPT);
      if (edited === undefined || edited.trim() === "") continue;
      const prompt = edited.trim() === DEFAULT_CLEANUP_PROMPT ? undefined : edited;
      await saveCleanup(ctx, configured, { ...withoutKey(cleanup, "prompt"), ...(prompt !== undefined ? { prompt } : {}) }, "Cleanup prompt saved");
    } else if (action === "reset-prompt") {
      await saveCleanup(ctx, configured, withoutKey(cleanup, "prompt"), "Cleanup prompt reset to default");
    } else if (action === "context") {
      const includeConversationContext = !cleanup.includeConversationContext;
      await saveCleanup(ctx, configured, { ...cleanup, includeConversationContext }, `Conversation context ${includeConversationContext ? "on" : "off"}`);
    }
  }
}

function withoutKey<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy = { ...value };
  delete (copy as Partial<T>)[key];
  return copy;
}

async function saveCleanup(
  ctx: ExtensionContext,
  configured: TranscribeSettings,
  cleanup: CleanupSettings,
  message: string,
): Promise<void> {
  await saveUpdatedSettings(ctx, configured, { ...configured, cleanup }, message);
}

export async function showSettingsMenu(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  configured: TranscribeSettings,
  registeredShortcut: string,
): Promise<boolean> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("Pi Voice settings require the interactive TUI", "error");
    return false;
  }

  let reload = configured.shortcut !== registeredShortcut;
  // Checked on open and refreshed whenever the Microphone row is activated,
  // where access problems are surfaced and fixed.
  let permission = microphonePermission();
  while (true) {
    const action = await showSettingsHome(ctx, configured, permission);
    if (!action) return reload;

    if (action === "preferred-languages") {
      const selection = await chooseLanguages(ctx, configured.preferredLanguages, {
        cancelLabel: "back",
      });
      if (!selection || languagesEqual(selection.languages, configured.preferredLanguages)) {
        continue;
      }
      await saveUpdatedSettings(
        ctx,
        configured,
        settingsWithPreferredLanguages(configured, selection.languages),
        "Preferred languages saved",
      );
      continue;
    }

    if (action === "model") {
      const updated = await runModelSelection(ctx, {
        shortcut: configured.shortcut,
        preferredLanguages: configured.preferredLanguages,
        transcriptionLanguage: configured.transcriptionLanguage,
        chineseOutput: configured.chineseOutput,
        currentModelId: configured.model.id,
        microphone: configured.microphone,
        voiceActivityDetection: configured.voiceActivityDetection,
        longformChunking: configured.longformChunking,
        transcribeFileExposure: configured.transcribeFileExposure,
        cleanup: configured.cleanup,
        postActivation: "stay",
        onPreferredLanguagesChange: async (preferredLanguages) => {
          if (languagesEqual(preferredLanguages, configured.preferredLanguages)) return;
          const next = settingsWithPreferredLanguages(configured, preferredLanguages);
          await writeSettings(next);
          Object.assign(configured, next);
          ctx.ui.notify("Preferred languages saved", "info");
        },
      });
      if (updated) Object.assign(configured, updated);
      continue;
    }

    if (action === "transcription-language") {
      const transcriptionLanguage = await chooseTranscriptionLanguage(ctx, configured);
      if (!transcriptionLanguage) continue;
      const model = getCatalogModel(configured.model.id)!;
      // Auto needs the detector on disk; choosing Auto again retries a failure.
      const policy = autoLanguagePolicy(model, configured.preferredLanguages);
      if (transcriptionLanguage === "auto" && policy.kind === "detect" && pendingDownloads(model, true).length) {
        downloadLanguageDetector(ctx, policy.languages[0]!);
      }
      if (transcriptionLanguage === configured.transcriptionLanguage) continue;
      const summary = transcriptionLanguageSummary(transcriptionLanguage, model);
      await saveUpdatedSettings(
        ctx,
        configured,
        { ...configured, transcriptionLanguage },
        `Transcription language saved as ${summary}`,
      );
      continue;
    }

    if (action === "chinese-output") {
      const chineseOutput = await chooseChineseOutput(ctx, configured.chineseOutput);
      if (!chineseOutput || chineseOutput === configured.chineseOutput) continue;
      const summary = chineseOutputSummary(chineseOutput);
      await saveUpdatedSettings(
        ctx,
        configured,
        { ...configured, chineseOutput },
        `Chinese output saved as ${summary}`,
      );
      continue;
    }

    if (action === "microphone") {
      permission = microphonePermission();
      if (permission === "denied" && process.platform === "darwin") {
        // Choosing a device is pointless while capture is blocked; go
        // straight to the fix.
        await openMacOSMicrophoneSettings(pi, ctx);
        continue;
      }
      const microphone = await chooseMicrophone(ctx, configured.microphone, permission);
      if (!microphone || microphonesEqual(microphone, configured.microphone)) continue;
      const summary = microphoneSummary(microphone);
      await saveUpdatedSettings(
        ctx,
        configured,
        { ...configured, microphone },
        `Microphone saved as ${summary}`,
      );
      continue;
    }

    if (action === "cleanup") {
      await editCleanup(ctx, configured);
      continue;
    }

    if (action === "shortcut") {
      const shortcut = await chooseShortcut(ctx, configured.shortcut);
      if (!shortcut || shortcut === configured.shortcut) continue;
      const saved = await saveUpdatedSettings(ctx, configured, {
        ...configured,
        shortcut,
      });
      if (saved) {
        reload = configured.shortcut !== registeredShortcut;
        ctx.ui.notify(
          `Shortcut saved as ${displayShortcut(shortcut)}. It will apply when settings close; other open Pi processes must be reloaded separately.`,
          "info",
        );
      }
    }
  }
}
