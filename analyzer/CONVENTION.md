# Simulator Video Recording Convention

Use Dart VM Service extension events to mark the exact video recording window
from an existing Dart VM action runner. Navigate the running app directly with
Flutter Driver commands; do not use the recorder or an integration test to
drive setup/navigation.

This avoids recording app launch and navigation setup. The test drives to the target state first, emits a start event, performs the debug action, then emits a stop event.

## Event Contract

```dart
import 'dart:developer' as developer;

developer.postEvent('SimulatorVideo.start', {
  'label': 'short-debug-label',
  'maxDurationMs': 15000,
});

// Perform the UI action that should be recorded.

developer.postEvent('SimulatorVideo.stop', {});
```

Optional frame timing should be emitted before the stop event:

```dart
import 'dart:developer' as developer;
import 'dart:ui';

import 'package:flutter/scheduler.dart';

final _simulatorVideoTimings = <FrameTiming>[];
TimingsCallback? _simulatorVideoTimingsCallback;

void startSimulatorVideoRecording({
  String label = 'short-debug-label',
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

The watcher saves each `SimulatorVideo.timing` payload as a
`<recording-name>.timing.json` sidecar and includes it in model analysis.
Emit timing before `SimulatorVideo.stop`; the watcher closes the VM Service
connection after stop so later events are not guaranteed to be captured.

Optional `SimulatorVideo.start` fields:

| Field | Purpose |
|------|---------|
| `label` | Used in the output filename |
| `maxDurationMs` | Safety timeout for the recording |
| `outputPath` | Explicit video path |
| `target` | `auto`, `ios`, `android`, or explicit `macos` |
| `device` | Simulator/device id, or `booted` |

`auto` never falls back to macOS. Use `target: 'macos'` only for explicit video
capture of a running Mac app; the recorder never sends desktop input or
controls app UI.

## Agent Workflow

```bash
simulator-video watch --vm-service-uri <dart-vm-service-uri>
```

Then drive the app through Flutter Driver commands. The watcher listens on the
VM Service `Extension` stream for `SimulatorVideo.start` and
`SimulatorVideo.stop`.

For a direct-control session, launch a Flutter Driver entrypoint first:

```bash
flutter run -d booted -t tool/driver_main.dart
```

Connect Flutter Driver to the printed VM Service URI, navigate to the target
state directly, and then use `simulator-video start`/`stop` or attach `watch`
to record event-marked playback.

## Gesture Fidelity

Drive the recorded UI action at a speed that matches the debugging need. This is especially important for animation, drag, scroll, fling, and gesture-threshold bugs.

Do not approximate a real drag by issuing many tiny slow pointer moves unless the issue being tested is specifically slow dragging. Prefer Flutter gesture APIs that encode the intended interaction directly:

- `fling` or explicit velocity for velocity-sensitive behavior.
- `timedDrag` or equivalent with an explicit duration for speed-sensitive dragging.
- A short settle wait after the action when the visual issue occurs during animation completion.

Keep app launch, navigation, and setup outside the recording window. Emit `SimulatorVideo.start` immediately before the realistic action and `SimulatorVideo.stop` after the action plus any necessary settle period.

## Frame Maps

For 1-3 second animation defects, analyze frame maps instead of relying only on a video model's sparse video sampling.

```bash
simulator-video frame-map /path/to/recording.mp4 \
  --start 0s \
  --duration 3s \
  --fps 60 \
  --width 720 \
  --out /tmp/recording-frame-map
```

This creates:

- `frames/frame_0000.png`, `frames/frame_0001.png`, ...
- `contact_sheet_000.jpg`, `contact_sheet_001.jpg`, ...
- `manifest.json` with timestamps and contact sheet frame ranges.

For model review, `simulator-video analyze` includes contact sheets plus `manifest.json` by default. It uses `15 FPS` unless `--motion-sensitive` is set, which raises frame-map extraction to `60 FPS`. If the model or human reviewer identifies a suspicious range, inspect or submit the individual frames around that range.

If a defect is expected but the model reports clean output, escalate resolution before trusting that result:

```bash
simulator-video analyze /path/to/recording.mp4 \
  --motion-sensitive \
  --width 1440 \
  --prompt "A subtle animation defect is expected; inspect high-resolution part sheets before declaring clean."
```

Higher `--width` values preserve more UI detail. When high-res tiles cannot fit into one contact sheet, the tool creates additional part sheets and records their frame ranges in `manifest.json`.

## Fallback

For ad hoc agent-driven UI where no Dart code can emit events, use:

```bash
simulator-video capture --timeout 30s -- <one action-runner command>
```

Prefer VM Service events for repeatable Flutter debugging.
