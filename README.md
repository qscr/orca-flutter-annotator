# Flutter Annotator for Orca

An [Orca](https://github.com/orca-app) plugin that brings a native **Annotate element** workflow to Flutter apps running on iOS Simulator and Android Emulator via **Dart VM Service** and **Flutter Widget Inspector**.

Tap any widget directly on the simulator, pick the right parent widget in the tree, write a short change request or question, and send structured Markdown feedback straight to your AI coding agent terminal or clipboard.

## Features

- **One-click iOS & Android launch** — Boots the selected simulator/emulator, opens Orca's embedded emulator tab in the current worktree, streams `flutter run` progress/logs, and auto-connects to Dart VM Service.
- **Zero-config + flexible launch profiles**:
  - Works out of the box with plain `flutter run` and auto-detects **FVM** (`.fvm/flutter_sdk`, `.fvmrc` + `$FVM_CACHE_PATH` / `~/fvm/versions/<version>`, or `fvm` in `PATH`) — including fresh git worktrees.
  - Automatically imports Dart/Flutter configurations from **`.vscode/launch.json`** (with JSONC comment and trailing-comma support).
  - Supports project-level **`.orca/flutter-annotator.json`** for custom flags, flavors, `--dart-define-from-file`, and conditional `preRun` hooks.
- **Draft-first widget annotation** — Tapping a widget previews it in a draft card instead of polluting your feedback list. Re-tap freely without losing typed text, switch to any ancestor widget in the tree (`Widget or parent`), then click **Add** or **Send now**.
- **Hot Reload / Hot Restart / Stop** — Control the running `flutter run` session right from the sidebar.
- **Structured Markdown output** — Includes widget name, intent (`change` / `question`), workspace-relative `file:line:column`, widget tree path, text preview, and your comment.

## Installation

1. Enable plugins in Orca (**Settings → Plugins → Turn on plugins**).
2. Clone this repository and load it into Orca:
   ```bash
   git clone https://github.com/<your-username>/orca-flutter-annotator.git
   orca plugin dev load /path/to/orca-flutter-annotator --json
   ```
   On first load, Orca prints the requested capabilities (`storage:own`, `workspace:read`, `terminal:read`, `terminal:send`, `agent:read`) and an approval command (`--approve <fingerprint>`). Run it to approve.
3. Open **Flutter Annotator** from the right sidebar (or run `orca plugin open local.flutter-annotator --panel flutter-annotator`).

## Usage

1. Choose **iOS** or **Android**, pick a device (and optional launch profile), and click **Launch**.
   - Already running `flutter run` in a terminal? Click **Find flutter run** (or paste the Dart VM Service URL manually).
2. Click **Annotate widget** (or press `Cmd+Option+A` / click **Flutter** in the status bar).
3. Tap any widget on the simulator:
   - Use **Widget or parent** to walk up the local widget tree if the tap landed on a leaf `Text` or `Icon`.
   - Choose **Change** or **Question**, type your feedback, and click **Add** (to batch multiple notes) or **Send now**.
4. Click **Send to agent** (to send to an open agent terminal) or **Copy Markdown** (`Cmd+V` into chat).

## Launch Profiles Configuration

### Option 1: `.vscode/launch.json` (automatic)

If your Flutter repository already has `.vscode/launch.json`, the plugin automatically discovers all `"type": "dart"` launch configurations (reading `program`, `flutterMode`, `toolArgs`, and `args` while stripping `-d`/`--device-id` so the device picker in Orca controls the target):

```jsonc
{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "Dev",
      "request": "launch",
      "type": "dart",
      "program": "lib/main_dev.dart",
      "args": ["--flavor", "dev", "--dart-define-from-file=${workspaceFolder}/env/dev.json"]
    }
  ]
}
```

### Option 2: `.orca/flutter-annotator.json`

For custom pre-run steps, multiple flavors, or git worktree secrets that live only in the main repository checkout, add `.orca/flutter-annotator.json` to your Flutter project:

```json
{
  "name": "Production",
  "preRun": "{dart} run tool/prepare_assets.dart",
  "preRunIfMissing": "build/generated/manifest.json",
  "flutterArgs": [
    "--dart-define-from-file=config/env.json",
    "--dart-define-from-file={localOrMainRepo:config/local/credentials.json}"
  ]
}
```

You can also define multiple named profiles:

```json
{
  "profiles": [
    {
      "name": "Dev",
      "program": "lib/main_dev.dart",
      "flutterArgs": ["--flavor", "dev"]
    },
    {
      "name": "Staging",
      "program": "lib/main_staging.dart",
      "flutterArgs": ["--flavor", "staging"]
    }
  ]
}
```

Supported placeholders in `command`, `preRun`, `program`, and `flutterArgs`:

| Placeholder | Resolves to |
| --- | --- |
| `{flutter}` | Resolved Flutter SDK executable (FVM or `PATH`) |
| `{dart}` | Resolved Dart SDK executable |
| `{deviceId}` | Selected iOS Simulator UDID or Android Emulator serial |
| `{workspace}` / `${workspaceFolder}` | Current Orca worktree directory |
| `{mainRepo}` | Main git repository root (when running in a child worktree) |
| `{localOrMainRepo:relative/path}` | Uses `relative/path` in the current worktree if present, otherwise falls back to `<mainRepo>/relative/path` |

## Development

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

## License

[MIT](LICENSE)
