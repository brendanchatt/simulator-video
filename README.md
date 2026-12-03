# Simulator Video

CLI for recording focused Flutter debugging windows and analyzing captured videos. `auto` records only iOS Simulators and Android emulators/devices. `--target macos` is an explicit video-only capture mode for a running Mac app; it never sends desktop input or controls app UI.

## Setup

Requires Node.js 22 or newer. Frame extraction and contact sheets require `ffmpeg` and `ffprobe` on PATH. iOS Simulator recording requires macOS and Xcode; Android recording requires `adb` and a connected emulator/device. Explicit macOS screen capture also requires FFmpeg and screen-recording permission.

From a local checkout:

```sh
npm link
simulator-video --help
```

No npm dependencies are required. `npm link` installs the executable from this checkout using Node on PATH; no machine-specific launcher is needed. You can also run `node index.js --help` directly.

For optional model analysis, set `GEMINI_API_KEY`, or copy `analyzer/.env.local.example` to `analyzer/.env.local` and provide your own key. Vertex AI fallback requires `gcloud` authentication and your own project, supplied through `GOOGLE_CLOUD_PROJECT`, `GCLOUD_PROJECT`, or the active gcloud project configuration. Model availability and access depend on your provider account; the analyzer currently uses fixed model identifiers.

## Data handling

Recording and `frame-map` generation run locally. `analyze`, `--analyze`, and capture commands with `--prompt` or `--prompt-file` send the recording and applicable contact sheets, manifest, timing data, and prompt to Google's Gemini or Vertex AI services. Manifests contain local file paths; recordings and timing payloads may include app data. Review the input before requesting cloud analysis. This is a publication of the tool, not of any captured app data.

Local credentials, videos, frames, contact sheets, manifests, logs, and timing sidecars are excluded from the repository. Keep generated output outside the source tree where possible. No cloud credentials or account project defaults are bundled.

## Checks

```sh
npm test
```

Tests use synthetic video and local command stubs. They do not record a screen or call a model API.

## Preferred Direct Dart VM Workflow

Launch the app with a dedicated Flutter Driver entrypoint, then navigate it
directly through its Dart VM Service using Flutter Driver commands. Confirm the
target UI is visible and use `simulator-video start` and `simulator-video stop`
to capture only the action under review.

`simulator-video` records and analyzes video; it does not navigate app UI.
Keep setup, navigation, and build/install outside the recording window. Use
`--motion-sensitive` when the review requires a 60 FPS frame map.

Create a driver entrypoint in the app project, for example
`tool/driver_main.dart`:

```dart
import 'package:flutter_driver/driver_extension.dart';
import 'package:your_app/main.dart' as app;

Future<void> main() async {
  enableFlutterDriverExtension();
  await app.main();
}
```

Add `flutter_driver` as a Flutter SDK dev dependency, then launch it on a
booted simulator/emulator:

```bash
flutter run -d booted -t tool/driver_main.dart
```

Connect your Dart VM/Flutter Driver client to the VM Service URI printed by
Flutter. Use direct commands such as `enter_text` and `tap` to navigate to the
reader. Only then start the recording.

## Optional VM Event Boundaries

For an existing instrumented Dart VM action runner, extension events
can start and stop the recording precisely. These events are optional and do
not make `simulator-video` an app-navigation tool.

To attach a watcher while the direct Flutter Driver session is running:

```bash
simulator-video watch \
  --vm-service-uri <dart-vm-service-uri> \
  --motion-sensitive \
  --prompt "Check this focused action for flicker, layout overflow, stale state, and jank."
```

The prompt is optional. Use `--analyze` to run the default visual QA prompt, `--prompt` for an inline task-specific prompt, or `--prompt-file` for a longer review brief. If no VM Service URI or no `SimulatorVideo.start` event is observed, the watcher fails instead of falling back to a lower-fidelity capture.

In an existing Dart VM action runner, emit VM Service extension events around
only the UI action that matters:

```dart
import 'dart:developer' as developer;

await navigateToTargetState();

developer.postEvent('SimulatorVideo.start', {
  'label': 'debug-action',
  'maxDurationMs': 15000,
});

await performActionUnderTest();

developer.postEvent('SimulatorVideo.stop', {});
```

Optional frame timing can be emitted before the stop event. The CLI saves it as
`<recording-name>.timing.json` beside the video and includes it in analysis:

```dart
import 'dart:developer' as developer;
import 'dart:ui';

import 'package:flutter/scheduler.dart';

final _simulatorVideoTimings = <FrameTiming>[];
TimingsCallback? _simulatorVideoTimingsCallback;

void startSimulatorVideoRecording({
  String label = 'debug-action',
  int maxDurationMs = 15000,
}) {
  _simulatorVideoTimings.clear();
  _simulatorVideoTimingsCallback ??= _simulatorVideoTimings.addAll;
  SchedulerBinding.instance.addTimingsCallback(_simulatorVideoTimingsCallback!);
  developer.postEvent('SimulatorVideo.start', {
    'label': label,
    'maxDurationMs': maxDurationMs,
  });
}

Future<void> stopSimulatorVideoRecording() async {
  await SchedulerBinding.instance.endOfFrame;
  final timings = List<FrameTiming>.of(_simulatorVideoTimings);
  final callback = _simulatorVideoTimingsCallback;
  if (callback != null) {
    SchedulerBinding.instance.removeTimingsCallback(callback);
  }
  developer.postEvent('SimulatorVideo.timing', summarizeFrameTimings(timings));
  developer.postEvent('SimulatorVideo.stop', {});
}

Map<String, Object?> summarizeFrameTimings(List<FrameTiming> timings) {
  double ms(Duration duration) => duration.inMicroseconds / 1000;
  double average(List<double> values) =>
      values.isEmpty ? 0 : values.reduce((a, b) => a + b) / values.length;
  double maxValue(List<double> values) =>
      values.isEmpty ? 0 : values.reduce((a, b) => a > b ? a : b);

  final spans = timings.map((timing) => ms(timing.totalSpan)).toList();
  final builds = timings.map((timing) => ms(timing.buildDuration)).toList();
  final rasters = timings.map((timing) => ms(timing.rasterDuration)).toList();
  int countOver(List<double> values, double budgetMs) =>
      values.where((valueMs) => valueMs > budgetMs).length;
  int combinedOverBudget(double budgetMs) {
    var count = 0;
    for (var i = 0; i < timings.length; i += 1) {
      if (builds[i] + rasters[i] > budgetMs) {
        count += 1;
      }
    }
    return count;
  }

  return {
    'frameCount': timings.length,
    'budget60HzMs': 1000 / 60,
    'budget120HzMs': 1000 / 120,
    'missedBuildFrames60Hz': countOver(builds, 1000 / 60),
    'missedRasterFrames60Hz': countOver(rasters, 1000 / 60),
    'pipelineOverBudgetFrames60Hz': combinedOverBudget(1000 / 60),
    'highLatencyFrames60Hz': countOver(spans, 1000 / 60),
    'missedBuildFrames120Hz': countOver(builds, 1000 / 120),
    'missedRasterFrames120Hz': countOver(rasters, 1000 / 120),
    'pipelineOverBudgetFrames120Hz': combinedOverBudget(1000 / 120),
    'highLatencyFrames120Hz': countOver(spans, 1000 / 120),
    'averageFrameSpanMs': average(spans),
    'worstFrameSpanMs': maxValue(spans),
    'averageBuildMs': average(builds),
    'worstBuildMs': maxValue(builds),
    'averageRasterMs': average(rasters),
    'worstRasterMs': maxValue(rasters),
  };
}
```

## Gesture Fidelity

The recorded action should be driven at the speed needed to reproduce the issue. For animation, drag, scroll, fling, and gesture-threshold bugs, do not split the interaction into many tiny slow steps unless the bug is specifically about slow dragging.

Prefer Flutter gesture APIs that express the real interaction:

- Use `fling` or a gesture with explicit velocity when velocity matters.
- Use `timedDrag` or equivalent with an explicit duration when drag speed matters.
- Keep setup/navigation outside the recording window, then record only the realistic action and its settle period.
- If the failure only appears at a specific speed, capture that speed and mention it in the analysis prompt.

For an already-running Flutter app/test with a known VM Service URI:

```bash
simulator-video watch \
  --vm-service-uri <dart-vm-service-uri> \
  --prompt-file /tmp/visual-review.md
```

## Frame Maps

Analysis includes a frame map by default: the original video plus contact sheets and a manifest. Use `--video-only` only when sparse video analysis is acceptable.

Default analysis extracts a `15 FPS` frame map from the full recorded window, up to `--max-frames 720`. Use `--motion-sensitive` for `60 FPS` when the issue is an animation, drag, scroll, fling, flicker, or other sub-second visual defect. If the requested recording window would exceed `--max-frames`, the tool fails with a concrete error; rerun with a shorter `--duration`, lower `--fps`, or higher `--max-frames` after deciding that is appropriate.

Use `frame-map` directly when you want to create the artifacts without calling the model. It extracts frames from a short window and creates contact sheets for model or human review.

```bash
simulator-video frame-map /tmp/debug-action.mp4 \
  --start 0s \
  --duration 3s \
  --fps 60 \
  --width 720 \
  --out /tmp/debug-action-frame-map
```

Default motion-sensitive shape:

- `1s` at `60 FPS` becomes `60` timestamped frames.
- `3s` at `60 FPS` becomes `180` timestamped frames.
- `12s` at `60 FPS` becomes `720` timestamped frames.
- Contact sheets allow up to `10x6` tiles, constrained by a default maximum width of `2400px`. At the default `720px` frame width, this produces `3x6` sheets (up to `18` frames each).
- Frames default to `720px` wide. Use higher widths such as `1080` or `1440` when small UI details matter.
- If higher-res frames cannot fit into one sheet, the tool automatically creates more part sheets with fewer columns.
- `manifest.json` maps every frame to a timestamp and lists each contact sheet's frame range.

If the model finds nothing but a defect was expected, rerun with higher resolution before concluding the UI is clean:

```bash
simulator-video analyze /tmp/debug-action.mp4 \
  --motion-sensitive \
  --width 1440 \
  --prompt "The defect is expected to be subtle; inspect high-res contact sheets before declaring clean."
```

`frame-map` requires `ffmpeg` and `ffprobe`.

## Commands

```bash
simulator-video watch --vm-service-uri <uri> --analyze
simulator-video watch --vm-service-uri <uri> --prompt "Check for visual regressions."
simulator-video watch --vm-service-uri <uri> --motion-sensitive --prompt "Check this reader animation."
simulator-video watch --vm-service-uri <uri> --prompt-file /tmp/review.md
simulator-video frame-map /path/to/video.mp4 --duration 3s --fps 60
simulator-video analyze /path/to/video.mp4 --prompt "Review this recording."
```

Manual and fallback commands remain available:

```bash
simulator-video start
simulator-video stop
simulator-video capture --timeout 30s -- <action command>
```

`capture` is deprecated as the primary Flutter path because it relies on the caller choosing the recording window. Prefer direct Dart VM Flutter Driver control, and use VM Service events when an existing action runner can emit them.

`start` and `capture` use a booted iOS Simulator or a connected Android emulator/device by default. Pass `--target macos` only to explicitly record a running Mac app. It records video only: navigation remains direct Flutter Driver/Dart VM control, and `auto` never falls back to macOS capture.

## Defaults

- Recordings: `/private/tmp/simulator-video-recordings/`
- State/logs: `/private/tmp/simulator-video-cli/`
- Override with `--output`, `SIMULATOR_VIDEO_OUTPUT_DIR`, or `SIMULATOR_VIDEO_STATE_DIR`.

## Analysis

```bash
simulator-video analyze /path/to/video.mp4
simulator-video analyze /path/to/video.mp4 --prompt "Check the checkout submit state."
simulator-video analyze /path/to/video.mp4 --prompt-file /tmp/visual-review.md
simulator-video analyze /path/to/video.mp4 --motion-sensitive
simulator-video analyze /path/to/video.mp4 --video-only
```

The analyzer loads `GEMINI_API_KEY` from the environment or from `analyzer/.env.local`. If no key is present, it falls back to Vertex AI through `gcloud`.

Analysis is printed to stdout under `The reply from the model:` with a preface that identifies it as model-generated review output, not canonical fact. Contact sheets and `manifest.json` are included with the model request by default so short animation defects are not hidden by sparse video sampling.
