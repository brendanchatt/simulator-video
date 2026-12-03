# Analysis Strategy

This tool currently sends model analysis both the original video and a contact-sheet frame map.

## Current Constraint

As of 2026-06-27, the Gemini video understanding path documents visual video sampling at 1 frame per second. That is too sparse for the primary purpose of this tool: detecting Flutter UI animation defects, flicker, drag/scroll artifacts, stale frames, duplicated controls, and other abnormalities that may last only 1-3 frames.

Because of that limitation, video-only model analysis is not the default.

## Current Policy

`simulator-video analyze` builds and includes frame-map artifacts by default:

- Original video for broad context and human replay.
- 15 FPS contact sheets for normal visual UI review.
- 60 FPS contact sheets when `--motion-sensitive` is used.
- `manifest.json` mapping each frame/tile to timestamps and source frame ranges.

By default, analysis maps the full recorded window up to `--max-frames 720`. The tool should fail with an explicit frame-count error instead of silently dropping part of the recording. For long recordings, choose a shorter `--duration`, lower `--fps`, or higher `--max-frames` deliberately.

The model should treat contact sheets and manifest data as the primary evidence for short animation timing. The video remains useful context, but it is not trusted by itself for frame-level animation QA.

## Resolution Escalation

Default contact sheets use compact frame width so they fit into a small number of images. When a defect is expected but not found, rerun analysis at higher resolution, for example:

```bash
simulator-video analyze /path/to/recording.mp4 \
  --motion-sensitive \
  --width 1440 \
  --prompt "A subtle animation defect is expected; inspect high-resolution part sheets before declaring clean."
```

If high-resolution frames cannot fit into one sheet, the tool splits the output into additional part sheets and records their frame ranges in `manifest.json`.

## Revisit Condition

This strategy should change if a video model/provider offers reliable high-temporal-resolution video analysis, for example:

- Configurable video sampling at 15 FPS or higher.
- Reliable frame-level inspection for 1-3 frame defects.
- Timestamped evidence tied to exact source frames.
- Cost and latency acceptable for short 1-3 second debug windows.

If those conditions are met, contact sheets can become optional or reserved for fallback/debugging. Until then, video plus contact-sheet frame maps are the default analysis package.

Reference checked for the current constraint: https://ai.google.dev/gemini-api/docs/video-understanding
