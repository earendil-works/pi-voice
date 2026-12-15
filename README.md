# Pi Voice

Local speech-to-text for Pi.

Press a keyboard shortcut, talk, and the resulting transcript will be put directly into your chat.

## Install

Install the npm package:

```bash
pi install npm:@earendil-works/pi-voice
```

If you prefer being on the development tip, you can install from GitHub:

```bash
pi install ssh://git@github.com/earendil-works/pi-voice
```

## Usage

The extension registers:

- a configurable terminal shortcut (`Ctrl+Space` by default) to start and stop recording;
- `/voice`, which does the same as the shortcut. While recording, `Space` also stops and transcribes, and `Escape` discards;
- a `transcribe_file` tool that the agent can use to transcribe local audio or video files;
- `/voice-settings` for preferred languages, model, transcription language, microphone, and shortcut settings.

`/transcribe` remains available as a compatibility alias for `/voice-settings`.

## Transcript cleanup

Off by default. When on, each dictation's raw transcript is sent to an LLM once more, which removes filler words (um, 嗯, 呃…), repetitions, and fixes punctuation, then the cleaned text is pasted. Configure it under **Cleanup** in `/voice-settings`:

- **Enabled**: turn cleanup on or off.
- **Model**: use the session model (default) or any authenticated model. If the chosen model is no longer available, the session model is used and you're warned once.
- **Thinking**: `off` (default) asks the model not to think; `minimal` always uses the model's lowest thinking level. Models that can't turn thinking off use their lowest level either way. If a provider rejects "off" with a 400 error, the request is retried once at the lowest level and that model keeps using it until Pi restarts.
- **Prompt**: edit the instructions in a multi-line editor. Reset restores the built-in prompt; only a customized prompt is saved.
- **Working folder**: the name of the current folder (not its full path) is always sent as a reference, so names and terms such as "pi" are spelled the way the project does.
- **Conversation context**: when on, the most recent user and assistant messages (up to about 2000 characters) are sent as reference for names and terms.

Cleanup applies only to dictation, not `transcribe_file`. It times out after 15 seconds. Pressing `Escape` while cleaning up pastes the raw transcript. If cleanup fails, the raw transcript is pasted and a warning says why. Requests go to the model's provider, so the transcript leaves your machine when cleanup is on. Set `PI_VOICE_DEBUG=1` to log the raw transcript.

## Upgrading from pi-transcribe

It's recommended to install Pi Voice via NPM. If you have an older install of pi-transcribe uninstall it via: 

```bash
pi remove git:github.com/earendil-works/pi-transcribe
```

If you installed it into a project with `-l`, run `pi remove -l git:github.com/earendil-works/pi-transcribe` from that project instead. Then install Pi Voice with:

```bash
pi install npm:@earendil-works/pi-voice
```

## File transcription and FFmpeg

The agent can call `transcribe_file` for local audio or video files. Decoded audio is limited to 512 MiB (about 2.3 hours). File decoding requires the `ffmpeg` executable. Install FFmpeg with your system package manager if you don't already have it installed

```bash
# macOS with Homebrew
brew install ffmpeg

# Debian or Ubuntu
sudo apt install ffmpeg

# Windows with winget
winget install Gyan.FFmpeg
```

If FFmpeg is installed outside `PATH`, point Pi Voice at it before starting Pi:

```bash
export PI_VOICE_FFMPEG_PATH=/path/to/ffmpeg
```

The legacy `PI_TRANSCRIBE_FFMPEG_PATH` variable remains supported when `PI_VOICE_FFMPEG_PATH` is not set.

When FFmpeg is unavailable, `transcribe_file` reports platform-specific guidance to the agent. The agent should ask before running a package-manager command. Model setup is still explicit: run `/voice-settings` once in the interactive TUI to choose and, after confirmation, download a local model.

### Keeping `transcribe_file` out of the context

To keep `transcribe_file` out of the model's tool list and the `codemode` description while leaving it discoverable and callable, set `transcribeFileExposure` in `~/.pi/agent/pi-voice.json` from `"direct"` to `"deferred"` once `/voice-settings` has run (add the key if the file predates it):

```json
"transcribeFileExposure": "deferred"
```

Applies on the next start or `/reload`. Scripts find it with `searchTools()` when `codemode` is enabled (`"defaultTools": ["+codemode"]`), and `tool_search` can load it if enabled. Requires Pi 0.99.2 or later; older Pi ignores it. Resuming a session started before the change keeps the tool declared in that session.

## Developing & Building Pi Voice

To develop or run it from a checkout:

```bash
git clone git@github.com:earendil-works/pi-voice.git
cd pi-voice
npm install --ignore-scripts
pi -e .
```

If you want to be able to re-run onboarding you can enable the debug env var when starting Pi. This enables the `/voice-onboarding` command.

```bash
PI_VOICE_DEBUG=1 pi -e /absolute/path/to/pi-voice
```
