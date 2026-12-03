#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const TOOL_DIR = __dirname;
const SCRATCH_DIR = process.env.SIMULATOR_VIDEO_OUTPUT_DIR || '/private/tmp/simulator-video-recordings';
const STATE_DIR = process.env.SIMULATOR_VIDEO_STATE_DIR || '/private/tmp/simulator-video-cli';
const STATE_FILE = path.join(STATE_DIR, 'active-recording.json');
const DEFAULT_ANDROID_REMOTE_PATH = '/sdcard/agent_recording.mp4';
const DEFAULT_START_EVENT = 'SimulatorVideo.start';
const DEFAULT_STOP_EVENT = 'SimulatorVideo.stop';
const DEFAULT_TIMING_EVENT = 'SimulatorVideo.timing';
const DEFAULT_RECORDING_TIMEOUT_MS = 15000;
const DEFAULT_WAIT_TIMEOUT_MS = 60000;
const DEFAULT_ANALYSIS_FRAME_MAP_FPS = 15;
const DEFAULT_FRAME_MAP_FPS = 60;
const DEFAULT_FRAME_MAP_DURATION_MS = 3000;
const DEFAULT_FRAME_MAP_MAX_FRAMES = 720;
const DEFAULT_FRAME_MAP_WIDTH = 720;
const DEFAULT_CONTACT_SHEET_COLUMNS = 10;
const DEFAULT_CONTACT_SHEET_ROWS = 6;
const DEFAULT_CONTACT_SHEET_MAX_WIDTH = 2400;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function printHelp() {
  console.log(`Usage:
  simulator-video start [--output <path>] [--device <id|booted>] [--target auto|ios|android|macos]
  simulator-video stop
  simulator-video status
  simulator-video analyze <path-to-video.mp4> [--prompt <text>|--prompt-file <path>] [--motion-sensitive|--fps 15]
  simulator-video frame-map <path-to-video.mp4> [--start 0s] [--duration 3s] [--fps 60] [--width 720] [--sheet-max-width 2400] [--out <dir>]
  simulator-video watch --vm-service-uri <uri> [--analyze] [--prompt <text>|--prompt-file <path>] [--motion-sensitive] [--timing-event ${DEFAULT_TIMING_EVENT}]
  simulator-video run [watch options] [--analyze] [--prompt <text>|--prompt-file <path>] [--motion-sensitive] [--timing-event ${DEFAULT_TIMING_EVENT}] -- <flutter command>
  simulator-video capture [deprecated fallback] [--analyze] [--timeout 15s] -- <action command>

Examples:
  simulator-video watch --vm-service-uri <uri> --motion-sensitive --prompt-file /tmp/visual-review.md
  simulator-video watch --vm-service-uri http://127.0.0.1:52732/abc=/ --prompt "Check for flicker."
  simulator-video frame-map /tmp/demo.mp4 --start 1s --duration 3s --fps 60
  simulator-video analyze /tmp/demo.mp4 --motion-sensitive

Correct direct-Dart-VM route (preferred): launch a dedicated Flutter Driver
entrypoint that calls enableFlutterDriverExtension(), then use Flutter Driver
commands over the app's Dart VM Service to navigate to the target UI. Once the
reader is visible, run "simulator-video start" immediately before playback and
"simulator-video stop" immediately after it. Use --motion-sensitive for a
60 FPS frame map. Do not record build/install. simulator-video never navigates
app UI itself.

Capture scope: auto records only a booted iOS Simulator or a connected Android
emulator/device. Explicit --target macos records video only; it never sends
desktop input or controls app UI, and auto never falls back to it. The analyze
command sends an existing recording plus a contact-sheet frame map to Gemini
for visual QA. By default, analysis maps the full recording window up to
--max-frames ${DEFAULT_FRAME_MAP_MAX_FRAMES}; pass
--duration/--max-frames when you need a different range. With watch/run,
--analyze uses the default review prompt, and --prompt/--prompt-file record then
analyze in one command. The watch/run commands start and stop recording from
Dart VM Service extension events after the app has reached the target UI. They
also save optional ${DEFAULT_TIMING_EVENT} payloads as a timing sidecar JSON
file. When run wraps "flutter test", the tool adds --machine automatically so
Flutter exposes the VM Service URI. The capture command is retained only as a
deprecated fallback for non-instrumented simulator/emulator actions and is
never used implicitly.`);
}

function parseArgs(argv) {
  const options = {
    command: argv[0],
    output: null,
    device: 'booted',
    target: 'auto',
    label: 'capture',
    videoPath: null,
    frameMapVideoPath: null,
    frameMapOutput: null,
    frameMapStartMs: 0,
    frameMapDurationMs: DEFAULT_FRAME_MAP_DURATION_MS,
    frameMapDurationExplicit: false,
    frameMapFps: argv[0] === 'frame-map' ? DEFAULT_FRAME_MAP_FPS : DEFAULT_ANALYSIS_FRAME_MAP_FPS,
    frameMapMaxFrames: DEFAULT_FRAME_MAP_MAX_FRAMES,
    frameMapWidth: DEFAULT_FRAME_MAP_WIDTH,
    contactSheetColumns: DEFAULT_CONTACT_SHEET_COLUMNS,
    contactSheetRows: DEFAULT_CONTACT_SHEET_ROWS,
    contactSheetMaxWidth: DEFAULT_CONTACT_SHEET_MAX_WIDTH,
    createContactSheets: true,
    includeFrameMapInAnalysis: true,
    motionSensitive: false,
    analyzeArgs: [],
    analyzeAfterCapture: false,
    vmServiceUri: null,
    timeoutMs: DEFAULT_RECORDING_TIMEOUT_MS,
    settleMs: 500,
    waitTimeoutMs: DEFAULT_WAIT_TIMEOUT_MS,
    startEvent: DEFAULT_START_EVENT,
    stopEvent: DEFAULT_STOP_EVENT,
    timingEvent: DEFAULT_TIMING_EVENT,
    runCommand: [],
    captureCommand: [],
  };

  if (options.command === '--help' || options.command === '-h') {
    options.command = 'help';
  }

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--output' || arg === '-o') {
      options.output = argv[++i];
    } else if (arg === '--out') {
      options.frameMapOutput = argv[++i];
    } else if (arg === '--device' || arg === '-d') {
      options.device = argv[++i];
    } else if (arg === '--target' || arg === '-t') {
      options.target = argv[++i];
    } else if (arg === '--label') {
      options.label = argv[++i];
    } else if (arg === '--analyze') {
      options.analyzeAfterCapture = true;
    } else if (arg === '--motion-sensitive') {
      options.motionSensitive = true;
      options.frameMapFps = DEFAULT_FRAME_MAP_FPS;
    } else if (arg === '--prompt' || arg === '--prompt-file') {
      const value = argv[++i];
      if (!value) throw new Error(`Missing value for ${arg}.`);
      options.analyzeArgs.push(arg, value);
      if (options.command !== 'analyze') {
        options.analyzeAfterCapture = true;
      }
    } else if (arg === '--vm-service-uri') {
      options.vmServiceUri = argv[++i];
    } else if (arg === '--timeout') {
      options.timeoutMs = parseDurationMs(argv[++i]);
    } else if (arg === '--start') {
      options.frameMapStartMs = parseDurationMs(argv[++i]);
    } else if (arg === '--duration') {
      options.frameMapDurationMs = parseDurationMs(argv[++i]);
      options.frameMapDurationExplicit = true;
    } else if (arg === '--fps') {
      options.frameMapFps = parsePositiveNumber(argv[++i], '--fps');
    } else if (arg === '--max-frames') {
      options.frameMapMaxFrames = parsePositiveInteger(argv[++i], '--max-frames');
    } else if (arg === '--width') {
      options.frameMapWidth = parsePositiveInteger(argv[++i], '--width');
    } else if (arg === '--sheet-max-width') {
      options.contactSheetMaxWidth = parsePositiveInteger(argv[++i], '--sheet-max-width');
    } else if (arg === '--columns') {
      options.contactSheetColumns = parsePositiveInteger(argv[++i], '--columns');
    } else if (arg === '--rows') {
      options.contactSheetRows = parsePositiveInteger(argv[++i], '--rows');
    } else if (arg === '--no-contact-sheet') {
      options.createContactSheets = false;
    } else if (arg === '--no-frame-map' || arg === '--video-only') {
      options.includeFrameMapInAnalysis = false;
    } else if (arg === '--settle' || arg === '--settle-ms') {
      options.settleMs = parseDurationMs(argv[++i]);
    } else if (arg === '--wait-timeout') {
      options.waitTimeoutMs = parseDurationMs(argv[++i]);
    } else if (arg === '--start-event') {
      options.startEvent = argv[++i];
    } else if (arg === '--stop-event') {
      options.stopEvent = argv[++i];
    } else if (arg === '--timing-event') {
      options.timingEvent = argv[++i];
    } else if (arg === '--' && options.command === 'run') {
      options.runCommand = argv.slice(i + 1);
      break;
    } else if (arg === '--' && options.command === 'capture') {
      options.captureCommand = argv.slice(i + 1);
      break;
    } else if (arg === '--help' || arg === '-h') {
      options.command = 'help';
    } else if (options.command === 'analyze' && !options.videoPath) {
      options.videoPath = arg;
    } else if (options.command === 'analyze') {
      options.analyzeArgs.push(arg);
    } else if (options.command === 'frame-map' && !options.frameMapVideoPath) {
      options.frameMapVideoPath = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function parsePositiveNumber(value, flagName) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error(`Invalid ${flagName} value "${value}". Use a positive number.`);
  }
  return number;
}

function parsePositiveInteger(value, flagName) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`Invalid ${flagName} value "${value}". Use a positive integer.`);
  }
  return number;
}

function parseDurationMs(value) {
  if (!value) throw new Error('Missing duration value.');
  const match = String(value).trim().match(/^(\d+(?:\.\d+)?)(ms|s|m)?$/);
  if (!match) {
    throw new Error(`Invalid duration "${value}". Use values like 500ms, 15s, or 1m.`);
  }
  const amount = Number(match[1]);
  const unit = match[2] || 'ms';
  if (unit === 'ms') return Math.round(amount);
  if (unit === 's') return Math.round(amount * 1000);
  if (unit === 'm') return Math.round(amount * 60 * 1000);
  throw new Error(`Unsupported duration unit: ${unit}`);
}

function defaultOutputPath() {
  ensureDir(SCRATCH_DIR);
  return path.join(SCRATCH_DIR, `sim_recording_${Date.now()}.mp4`);
}

function defaultLabeledOutputPath(label) {
  ensureDir(SCRATCH_DIR);
  const safeLabel = String(label || 'capture')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'capture';
  return path.join(SCRATCH_DIR, `${safeLabel}-${Date.now()}.mp4`);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: options.stdio || ['ignore', 'pipe', 'pipe'],
  });
}

function listBootedSimulators() {
  try {
    const list = run('xcrun', ['simctl', 'list', 'devices', 'booted']);
    return list
      .split('\n')
      .map(line => line.match(/\(([0-9A-F-]{36})\)\s+\(Booted\)/i)?.[1])
      .filter(Boolean);
  } catch {
    return [];
  }
}

function checkSimulatorBooted(device = 'booted') {
  const bootedDevices = listBootedSimulators();
  if (device === 'booted') return bootedDevices.length > 0;
  return bootedDevices.includes(device);
}

function getAndroidDevices() {
  try {
    const output = run('adb', ['devices']);
    return output
      .split('\n')
      .map(line => line.trim().split(/\s+/))
      .filter(parts => parts.length === 2 && parts[1] === 'device')
      .map(parts => parts[0]);
  } catch {
    return [];
  }
}

function getFfmpegPath() {
  try {
    return run('which', ['ffmpeg']).trim();
  } catch {
    if (fs.existsSync('/opt/homebrew/bin/ffmpeg')) return '/opt/homebrew/bin/ffmpeg';
    if (fs.existsSync('/usr/local/bin/ffmpeg')) return '/usr/local/bin/ffmpeg';
    return null;
  }
}

function getFfmpegScreenDevice(ffmpegPath) {
  try {
    run(ffmpegPath, ['-f', 'avfoundation', '-list_devices', 'true', '-i', '']);
  } catch (error) {
    const output = `${error.stdout || ''}\n${error.stderr || ''}`;
    const match = output.match(/\[(\d+)\]\s+Capture screen/i);
    if (match) return match[1];
  }
  // AVFoundation uses the primary screen as index 1 on systems that do not
  // label the device in ffmpeg's discovery output.
  return '1';
}

function getFfprobePath() {
  try {
    return run('which', ['ffprobe']).trim();
  } catch {
    if (fs.existsSync('/opt/homebrew/bin/ffprobe')) return '/opt/homebrew/bin/ffprobe';
    if (fs.existsSync('/usr/local/bin/ffprobe')) return '/usr/local/bin/ffprobe';
    return null;
  }
}

function requireFfmpegTool(toolName, getter) {
  const toolPath = getter();
  if (toolPath) return toolPath;
  throw new Error(`${toolName} is required for frame-map. Install ffmpeg, for example: brew install ffmpeg`);
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeState(state) {
  ensureDir(STATE_DIR);
  fs.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

function clearState() {
  try {
    fs.unlinkSync(STATE_FILE);
  } catch {
    // No active state file.
  }
}

function processExists(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function assertNoActiveRecording() {
  const state = readState();
  if (!state) return;
  if (processExists(state.pid)) {
    throw new Error(`Recording already running with PID ${state.pid}. Stop it first with: simulator-video stop`);
  }
  clearState();
}

function spawnRecorder(command, args, logPath, { detached }) {
  const logFd = fs.openSync(logPath, 'a');
  const child = spawn(command, args, {
    detached,
    stdio: ['ignore', logFd, logFd],
  });
  if (detached) child.unref();
  fs.closeSync(logFd);
  return child;
}

function chooseRecorder(options) {
  const target = options.target;
  if (!['auto', 'ios', 'android', 'macos'].includes(target)) {
    throw new Error(`Invalid target "${target}". Use auto, ios, android, or macos.`);
  }

  if ((target === 'auto' || target === 'ios') && checkSimulatorBooted(options.device)) {
    return {
      type: 'ios',
      command: 'xcrun',
      args: ['simctl', 'io', options.device, 'recordVideo', options.output],
    };
  }

  if (target === 'ios') {
    throw new Error('No booted iOS Simulator was found.');
  }

  const androidDevices = getAndroidDevices();
  if ((target === 'auto' || target === 'android') && androidDevices.length > 0) {
    const deviceId = options.device === 'booted' ? androidDevices[0] : options.device;
    return {
      type: 'android',
      command: 'adb',
      args: ['-s', deviceId, 'shell', 'screenrecord', '--time-limit', '180', DEFAULT_ANDROID_REMOTE_PATH],
      androidDevice: deviceId,
      androidRemotePath: DEFAULT_ANDROID_REMOTE_PATH,
    };
  }

  if (target === 'android') {
    throw new Error('No connected Android Emulator/device was found.');
  }

  if (target === 'macos') {
    const ffmpegPath = getFfmpegPath();
    if (!ffmpegPath) {
      throw new Error('ffmpeg is required for explicit macOS video recording.');
    }
    const screenDevice = getFfmpegScreenDevice(ffmpegPath);
    // This recorder has no input or UI-control capability. macOS capture is
    // explicit only: auto always stops after iOS/Android discovery above.
    return {
      type: 'macos',
      command: ffmpegPath,
      args: [
        '-y',
        '-f', 'avfoundation',
        '-i', `${screenDevice}:none`,
        '-pix_fmt',
        'yuv420p',
        options.output,
      ],
    };
  }

  throw new Error(
    'No booted iOS Simulator or connected Android emulator/device was found. Boot a simulator/emulator, navigate through Flutter Driver over the Dart VM Service, and record the reader with SimulatorVideo.start/stop. Use --target macos only for explicit video capture of a running Mac app.',
  );
}

function startRecording(options) {
  assertNoActiveRecording();

  const { child, state } = startRecordingProcess(options, { detached: true });
  writeState(state);

  console.log(`${state.type} recording started`);
  console.log(`pid: ${child.pid}`);
  console.log(`output: ${state.outputPath}`);
  console.log(`stop: simulator-video stop`);
}

function startRecordingProcess(options, { detached }) {
  const outputPath = path.resolve(options.output || defaultLabeledOutputPath(options.label) || defaultOutputPath());
  ensureDir(path.dirname(outputPath));
  const logPath = path.join(STATE_DIR, 'recorder.log');
  ensureDir(STATE_DIR);

  if (fs.existsSync(outputPath)) {
    fs.unlinkSync(outputPath);
  }

  const recorder = chooseRecorder({ ...options, output: outputPath });
  const child = spawnRecorder(recorder.command, recorder.args, logPath, { detached });

  return {
    child,
    state: {
    pid: child.pid,
    type: recorder.type,
    command: recorder.command,
    args: recorder.args,
    outputPath,
    logPath,
    androidDevice: recorder.androidDevice || null,
    androidRemotePath: recorder.androidRemotePath || null,
    startedAt: new Date().toISOString(),
    },
  };
}

function waitForProcessExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processExists(pid)) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return !processExists(pid);
}

function waitForOutputFile(outputPath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
      return true;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0;
}

function stopRecording() {
  const state = readState();
  if (!state) {
    console.log('No active recording.');
    return;
  }

  finishRecordingProcess(state);
  clearState();
  printStoppedRecording(state);
}

function finishRecordingProcess(state) {
  if (processExists(state.pid)) {
    process.kill(state.pid, 'SIGINT');
    waitForProcessExit(state.pid, 5000);
  }

  if (state.type === 'android') {
    run('adb', ['-s', state.androidDevice, 'pull', state.androidRemotePath, state.outputPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      run('adb', ['-s', state.androidDevice, 'shell', 'rm', state.androidRemotePath]);
    } catch {
      // Ignore device cleanup failures.
    }
  } else {
    waitForOutputFile(state.outputPath, 5000);
  }
}

function printStoppedRecording(state) {
  if (!fs.existsSync(state.outputPath)) {
    throw new Error(`Recording stopped but no output file was found. Log: ${state.logPath}`);
  }

  const sizeMb = fs.statSync(state.outputPath).size / 1024 / 1024;
  if (sizeMb === 0) {
    throw new Error(`Recording stopped but output file is empty. Log: ${state.logPath}`);
  }

  console.log('Recording stopped');
  console.log(`output: ${state.outputPath}`);
  console.log(`size: ${sizeMb.toFixed(2)} MB`);
  warnIfRecordingLooksSparse(state.outputPath, state.logPath);
}

function warnIfRecordingLooksSparse(outputPath, logPath) {
  let metadata;
  try {
    metadata = readVideoMetadata(outputPath);
  } catch (error) {
    console.error(`[simulator-video] warning: could not inspect recording metadata: ${error.message}`);
    return;
  }

  const stream = metadata.streams?.[0] || {};
  const durationSeconds = Number(metadata.format?.duration || stream.duration || 0);
  const frameCount = Number(stream.nb_frames || 0);
  const averageFps = frameRateFromRatio(stream.avg_frame_rate);

  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    console.error(`[simulator-video] warning: recording has no measurable duration. Log: ${logPath}`);
    return;
  }

  const effectiveFps = averageFps && Number.isFinite(averageFps)
    ? averageFps
    : frameCount > 0
      ? frameCount / durationSeconds
      : 0;

  if ((frameCount > 0 && frameCount < 10 && durationSeconds > 5) || effectiveFps < 1) {
    console.error(`[simulator-video] warning: recording looks sparse (${durationSeconds.toFixed(1)}s, ${frameCount || 'unknown'} frames, ${effectiveFps.toFixed(2)} fps).`);
    console.error('[simulator-video] This often means recording covered build/install or an idle/stuck simulator, not useful app UI.');
    console.error('[simulator-video] For appearance checks, wait until the app is launched and visible, or use VM Service start/stop events around the target interaction.');
  }
}

function showStatus() {
  const state = readState();
  if (!state) {
    console.log('No active recording.');
    return;
  }

  const running = processExists(state.pid);
  console.log(running ? 'Recording is active.' : 'Recording state exists, but process is not running.');
  console.log(`pid: ${state.pid}`);
  console.log(`type: ${state.type}`);
  console.log(`output: ${state.outputPath}`);
  console.log(`started: ${state.startedAt}`);
  console.log(`log: ${state.logPath}`);

  if (!running) {
    process.exitCode = 1;
  }
}

function analyzeVideo(options) {
  if (!options.videoPath) {
    throw new Error('Missing video path. Usage: simulator-video analyze /path/to/video.mp4');
  }

  runAnalyzerWithFrameMap(options.videoPath, options);
}

function runAnalyzer(videoPath, analyzeArgs = []) {
  const analyzerScript = path.join(TOOL_DIR, 'analyzer', 'run_analyzer.sh');
  execFileSync(analyzerScript, [videoPath, ...analyzeArgs], {
    stdio: 'inherit',
  });
}

function runAnalyzerWithFrameMap(videoPath, options) {
  const analyzeArgs = [...options.analyzeArgs];
  if (options.includeFrameMapInAnalysis) {
    const frameMapOptions = {
      ...options,
      frameMapVideoPath: videoPath,
    };
    if (!options.frameMapDurationExplicit) {
      const metadata = readVideoMetadata(videoPath);
      const durationSeconds = Number(metadata.format?.duration || metadata.streams?.[0]?.duration || 0);
      if (Number.isFinite(durationSeconds) && durationSeconds > 0) {
        frameMapOptions.frameMapDurationMs = Math.ceil(durationSeconds * 1000);
        console.error(`[simulator-video] frame map duration: full recording (${secondsString(frameMapOptions.frameMapDurationMs)})`);
      }
    }
    const frameMap = frameMapVideo({
      ...frameMapOptions,
    });
    analyzeArgs.push('--manifest', frameMap.manifestPath);
    for (const sheetPath of frameMap.contactSheetPaths) {
      analyzeArgs.push('--image', sheetPath);
    }
  }

  runAnalyzer(videoPath, analyzeArgs);
}

function analyzeRecordingIfRequested(result, options) {
  if (!options.analyzeAfterCapture) return;
  if (!result?.outputPath) {
    throw new Error('Analysis requested, but no recording was captured.');
  }

  console.error(`[simulator-video] analyzing recording: ${result.outputPath}`);
  const analyzeOptions = result.timingPath
    ? {
      ...options,
      analyzeArgs: [...options.analyzeArgs, '--timing', result.timingPath],
    }
    : options;
  runAnalyzerWithFrameMap(result.outputPath, analyzeOptions);
}

function safePathSegment(value) {
  return String(value || 'video')
    .trim()
    .replace(/\.[^.]+$/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'video';
}

function secondsString(ms) {
  return (ms / 1000).toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

function readVideoMetadata(videoPath) {
  const ffprobePath = requireFfmpegTool('ffprobe', getFfprobePath);
  const output = run(ffprobePath, [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,avg_frame_rate,r_frame_rate,nb_frames,duration',
    '-show_entries', 'format=duration',
    '-of', 'json',
    videoPath,
  ]);
  return JSON.parse(output);
}

function frameRateFromRatio(value) {
  if (!value || typeof value !== 'string') return null;
  const [numerator, denominator] = value.split('/').map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return null;
  }
  return numerator / denominator;
}

function defaultFrameMapDir(videoPath) {
  const baseName = safePathSegment(path.basename(videoPath));
  return path.join('/private/tmp/simulator-video-frame-maps', `${baseName}-${Date.now()}`);
}

function listFrameFiles(framesDir) {
  return fs.readdirSync(framesDir)
    .filter(file => /^frame_\d+\.png$/.test(file))
    .sort();
}

function clearFrameMapOutput(outputDir) {
  const framesDir = path.join(outputDir, 'frames');
  if (fs.existsSync(framesDir)) {
    for (const file of fs.readdirSync(framesDir)) {
      if (/^frame_\d+\.png$/.test(file)) {
        fs.unlinkSync(path.join(framesDir, file));
      }
    }
  }
  if (fs.existsSync(outputDir)) {
    for (const file of fs.readdirSync(outputDir)) {
      if (/^contact_sheet_\d+\.jpg$/.test(file) || file === 'manifest.json') {
        fs.unlinkSync(path.join(outputDir, file));
      }
    }
  }
}

function buildFrameManifest(options, videoPath, outputDir, metadata, frameFiles, contactSheets) {
  const frames = frameFiles.map((file, index) => ({
    index,
    timestampMs: Math.round(options.frameMapStartMs + (index * 1000 / options.frameMapFps)),
    timestamp: secondsString(options.frameMapStartMs + (index * 1000 / options.frameMapFps)),
    file: path.join('frames', file),
  }));
  const stream = metadata.streams?.[0] || {};
  return {
    sourceVideo: videoPath,
    outputDir,
    requested: {
      startMs: options.frameMapStartMs,
      durationMs: options.frameMapDurationMs,
      fps: options.frameMapFps,
      maxFrames: options.frameMapMaxFrames,
      width: options.frameMapWidth,
    },
    source: {
      width: stream.width || null,
      height: stream.height || null,
      avgFrameRate: frameRateFromRatio(stream.avg_frame_rate),
      realFrameRate: frameRateFromRatio(stream.r_frame_rate),
      streamDurationSeconds: stream.duration ? Number(stream.duration) : null,
      formatDurationSeconds: metadata.format?.duration ? Number(metadata.format.duration) : null,
      declaredFrames: stream.nb_frames ? Number(stream.nb_frames) : null,
    },
    extracted: {
      frameCount: frameFiles.length,
      frameIntervalMs: Math.round(1000 / options.frameMapFps),
      framesDir: path.join(outputDir, 'frames'),
      contactSheetColumns: options.contactSheetColumns,
      contactSheetRows: options.contactSheetRows,
      contactSheetMaxWidth: options.contactSheetMaxWidth,
      contactSheets,
    },
    frames,
  };
}

function sheetPartName(index) {
  let value = index + 1;
  let name = '';
  while (value > 0) {
    value -= 1;
    name = String.fromCharCode(97 + (value % 26)) + name;
    value = Math.floor(value / 26);
  }
  return name;
}

function createContactSheets(options, framesDir, outputDir, frameCount, ffmpegPath) {
  if (!options.createContactSheets || frameCount === 0) return [];
  const fitColumns = Math.max(1, Math.floor(options.contactSheetMaxWidth / options.frameMapWidth));
  const columns = Math.max(1, Math.min(options.contactSheetColumns, fitColumns));
  const rows = options.contactSheetRows;
  const perSheet = columns * rows;
  const sheetCount = Math.ceil(frameCount / perSheet);
  const sheets = [];

  for (let sheetIndex = 0; sheetIndex < sheetCount; sheetIndex += 1) {
    const startFrame = sheetIndex * perSheet;
    const frameCountForSheet = Math.min(perSheet, frameCount - startFrame);
    const sheetName = `contact_sheet_${String(sheetIndex).padStart(3, '0')}.jpg`;
    const sheetPath = path.join(outputDir, sheetName);
    execFileSync(ffmpegPath, [
      '-hide_banner',
      '-loglevel', 'error',
      '-framerate', String(options.frameMapFps),
      '-start_number', String(startFrame),
      '-i', path.join(framesDir, 'frame_%04d.png'),
      '-frames:v', '1',
      '-vf', `tile=${columns}x${rows}:nb_frames=${frameCountForSheet}:padding=6:margin=6`,
      '-q:v', '3',
      sheetPath,
    ], { stdio: 'inherit' });
    sheets.push({
      file: sheetName,
      startFrame,
      endFrame: startFrame + frameCountForSheet - 1,
      startTimestampMs: Math.round(options.frameMapStartMs + (startFrame * 1000 / options.frameMapFps)),
      endTimestampMs: Math.round(options.frameMapStartMs + ((startFrame + frameCountForSheet - 1) * 1000 / options.frameMapFps)),
      columns,
      rows,
      part: sheetCount === 1 ? null : sheetPartName(sheetIndex),
    });
  }

  return sheets;
}

function frameMapVideo(options) {
  if (!options.frameMapVideoPath) {
    throw new Error('Missing video path. Usage: simulator-video frame-map /path/to/video.mp4 --duration 3s --fps 60');
  }

  const videoPath = path.resolve(options.frameMapVideoPath);
  if (!fs.existsSync(videoPath)) {
    throw new Error(`Video file not found: ${videoPath}`);
  }

  const expectedFrames = Math.ceil(options.frameMapDurationMs * options.frameMapFps / 1000);
  if (expectedFrames > options.frameMapMaxFrames) {
    throw new Error(`Requested ${expectedFrames} frames, which exceeds --max-frames ${options.frameMapMaxFrames}. Shorten --duration, lower --fps, or raise --max-frames.`);
  }

  const ffmpegPath = requireFfmpegTool('ffmpeg', getFfmpegPath);
  const metadata = readVideoMetadata(videoPath);
  const outputDir = path.resolve(options.frameMapOutput || defaultFrameMapDir(videoPath));
  const framesDir = path.join(outputDir, 'frames');
  clearFrameMapOutput(outputDir);
  ensureDir(framesDir);

  execFileSync(ffmpegPath, [
    '-hide_banner',
    '-loglevel', 'error',
    '-ss', secondsString(options.frameMapStartMs),
    '-t', secondsString(options.frameMapDurationMs),
    '-i', videoPath,
    '-vf', `fps=${options.frameMapFps},scale=${options.frameMapWidth}:-1`,
    '-start_number', '0',
    path.join(framesDir, 'frame_%04d.png'),
  ], { stdio: 'inherit' });

  const frameFiles = listFrameFiles(framesDir);
  if (frameFiles.length === 0) {
    throw new Error('No frames were extracted. Check --start, --duration, and the video file.');
  }

  const contactSheets = createContactSheets(options, framesDir, outputDir, frameFiles.length, ffmpegPath);
  const manifest = buildFrameManifest(options, videoPath, outputDir, metadata, frameFiles, contactSheets);
  const manifestPath = path.join(outputDir, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  console.log('Frame map created');
  console.log(`output: ${outputDir}`);
  console.log(`manifest: ${manifestPath}`);
  console.log(`frames: ${frameFiles.length}`);
  if (contactSheets.length > 0) {
    console.log(`contact sheets: ${contactSheets.map(sheet => sheet.file).join(', ')}`);
  }

  return {
    outputDir,
    manifestPath,
    frameCount: frameFiles.length,
    contactSheetPaths: contactSheets.map(sheet => path.join(outputDir, sheet.file)),
  };
}

function runActionCommand(command, timeoutMs) {
  return new Promise(resolve => {
    const child = spawn(command[0], command.slice(1), {
      stdio: 'inherit',
    });

    let settled = false;
    let didTimeout = false;
    const timeout = setTimeout(() => {
      didTimeout = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!settled) child.kill('SIGKILL');
      }, 1500).unref();
    }, timeoutMs);

    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ exitCode: 1, signal: null, error, didTimeout });
    });

    child.on('close', (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ exitCode, signal, error: null, didTimeout });
    });
  });
}

async function validateVmServiceIfProvided(options) {
  if (!options.vmServiceUri) return;
  const wsUri = vmServiceToWebSocketUri(options.vmServiceUri);
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUri);
    const timeout = setTimeout(() => {
      try {
        ws.close();
      } catch {
        // Ignore close failures.
      }
      reject(new Error(`Timed out connecting to Dart VM Service at ${options.vmServiceUri}`));
    }, 3000);

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getVM',
        params: {},
      }));
    });

    ws.addEventListener('message', event => {
      const raw = typeof event.data === 'string' ? event.data : event.data.toString();
      const message = JSON.parse(raw);
      if (message.id !== 1) return;
      clearTimeout(timeout);
      ws.close();
      if (message.error) {
        reject(new Error(`Dart VM Service rejected getVM: ${message.error.message || JSON.stringify(message.error)}`));
      } else {
        resolve();
      }
    });

    ws.addEventListener('error', () => {
      clearTimeout(timeout);
      reject(new Error(`Could not connect to Dart VM Service at ${options.vmServiceUri}`));
    });
  });
}

async function captureAction(options) {
  if (!options.captureCommand.length) {
    throw new Error('Missing action command after --. capture is deprecated; prefer simulator-video watch/run with SimulatorVideo.start/stop events.');
  }

  assertNoActiveRecording();
  await validateVmServiceIfProvided(options);

  const { child, state } = startRecordingProcess(options, { detached: false });
  console.log(`${state.type} recording started`);
  console.log(`pid: ${child.pid}`);
  console.log(`output: ${state.outputPath}`);
  console.log(`action: ${options.captureCommand.join(' ')}`);

  let actionResult;
  let stopError = null;
  try {
    actionResult = await runActionCommand(options.captureCommand, options.timeoutMs);
    if (options.settleMs > 0) {
      await sleep(options.settleMs);
    }
  } finally {
    try {
      finishRecordingProcess(state);
      printStoppedRecording(state);
      analyzeRecordingIfRequested({ outputPath: state.outputPath }, options);
    } catch (error) {
      stopError = error;
    }
  }

  if (stopError) throw stopError;
  if (actionResult?.error) throw actionResult.error;
  if (actionResult?.didTimeout) {
    process.exitCode = 124;
    console.error(`Action timed out after ${options.timeoutMs}ms.`);
    return;
  }
  if (actionResult?.signal) {
    process.exitCode = 1;
    console.error(`Action exited from signal ${actionResult.signal}.`);
    return;
  }
  process.exitCode = actionResult?.exitCode || 0;
}

function vmServiceToWebSocketUri(vmServiceUri) {
  const uri = new URL(vmServiceUri);
  if (uri.protocol === 'http:') uri.protocol = 'ws:';
  if (uri.protocol === 'https:') uri.protocol = 'wss:';
  if (uri.protocol !== 'ws:' && uri.protocol !== 'wss:') {
    throw new Error(`Unsupported VM Service URI protocol: ${uri.protocol}`);
  }

  if (!uri.pathname.endsWith('/')) uri.pathname += '/';
  if (!uri.pathname.endsWith('/ws/')) uri.pathname += 'ws';
  return uri.toString();
}

function extensionDataValue(data, key, fallback) {
  if (!data || typeof data !== 'object') return fallback;
  return data[key] ?? fallback;
}

function extensionEventData(event) {
  return event.extensionData?.data || event.extensionData || {};
}

function timingSidecarPath(outputPath) {
  const parsed = path.parse(outputPath);
  return path.join(parsed.dir, `${parsed.name}.timing.json`);
}

function writeTimingSidecar(outputPath, timingEvents) {
  if (!outputPath || timingEvents.length === 0) return null;
  const timingPath = timingSidecarPath(outputPath);
  fs.writeFileSync(timingPath, `${JSON.stringify({
    sourceVideo: outputPath,
    recordedAt: new Date().toISOString(),
    eventCount: timingEvents.length,
    events: timingEvents,
  }, null, 2)}\n`);
  console.error(`[simulator-video] timing sidecar: ${timingPath}`);
  return timingPath;
}

function waitForVmServiceRecording(options) {
  if (!options.vmServiceUri) {
    throw new Error('Missing --vm-service-uri.');
  }
  if (typeof WebSocket === 'undefined') {
    throw new Error('This Node runtime does not provide WebSocket. Use Node 22+ or newer.');
  }

  const wsUri = vmServiceToWebSocketUri(options.vmServiceUri);
  let ws;
  let nextId = 1;
  let recordingState = null;
  let recordingTimeout = null;
  let waitTimeout = null;
  let finished = false;
  let stopError = null;
  const timingEvents = [];
  let result = { outputPath: null, timingPath: null, started: false, reason: null };

  function send(method, params = {}) {
    ws.send(JSON.stringify({
      jsonrpc: '2.0',
      id: nextId++,
      method,
      params,
    }));
  }

  function stopWithReason(reason) {
    if (finished) return;
    finished = true;
    clearTimeout(recordingTimeout);
    clearTimeout(waitTimeout);

    try {
      if (recordingState) {
        console.error(`[simulator-video] stopping recording: ${reason}`);
        finishRecordingProcess(recordingState);
        printStoppedRecording(recordingState);
        const timingPath = writeTimingSidecar(recordingState.outputPath, timingEvents);
        result = {
          outputPath: recordingState.outputPath,
          timingPath,
          started: true,
          reason,
        };
      } else {
        console.error(`[simulator-video] no recording started: ${reason}`);
        result = {
          outputPath: null,
          timingPath: null,
          started: false,
          reason,
        };
      }
    } catch (error) {
      stopError = error;
    } finally {
      try {
        ws.close();
      } catch {
        // Ignore close failures.
      }
    }
  }

  function startFromEvent(event) {
    if (recordingState) {
      console.error('[simulator-video] start event ignored because recording is already active.');
      return;
    }

    const data = extensionEventData(event);
    const label = extensionDataValue(data, 'label', 'vm-service-recording');
    const eventOutput = extensionDataValue(data, 'outputPath', null);
    const eventTimeout = extensionDataValue(data, 'maxDurationMs', null);
    const timeoutMs = Number(eventTimeout || options.timeoutMs);
    const target = extensionDataValue(data, 'target', options.target);
    const device = extensionDataValue(data, 'device', options.device);

    const startOptions = {
      ...options,
      output: eventOutput || options.output || path.join(SCRATCH_DIR, `${label}-${Date.now()}.mp4`),
      target,
      device,
    };

    const { child, state } = startRecordingProcess(startOptions, { detached: false });
    recordingState = state;
    console.error(`[simulator-video] recording started from VM event "${event.extensionKind}"`);
    console.error(`[simulator-video] pid: ${child.pid}`);
    console.error(`[simulator-video] output: ${state.outputPath}`);
    recordingTimeout = setTimeout(() => stopWithReason(`timeout ${timeoutMs}ms`), timeoutMs);
  }

  function collectTimingFromEvent(event) {
    if (!recordingState) {
      console.error(`[simulator-video] timing event ignored because no recording is active.`);
      return;
    }

    timingEvents.push({
      receivedAt: new Date().toISOString(),
      extensionKind: event.extensionKind,
      data: extensionEventData(event),
    });
    console.error(`[simulator-video] captured timing event "${event.extensionKind}"`);
  }

  return new Promise((resolve, reject) => {
    ws = new WebSocket(wsUri);

    ws.addEventListener('open', () => {
      send('streamListen', { streamId: 'Extension' });
      waitTimeout = setTimeout(() => {
        stopWithReason(`wait timeout ${options.waitTimeoutMs}ms before ${options.startEvent}`);
      }, options.waitTimeoutMs);
      console.error(`[simulator-video] listening for ${options.startEvent}/${options.stopEvent} at ${wsUri}`);
    });

    ws.addEventListener('message', event => {
      const raw = typeof event.data === 'string' ? event.data : event.data.toString();
      const message = JSON.parse(raw);
      if (message.method !== 'streamNotify') return;
      const vmEvent = message.params?.event;
      if (!vmEvent || message.params?.streamId !== 'Extension') return;

      if (vmEvent.extensionKind === options.startEvent) {
        clearTimeout(waitTimeout);
        startFromEvent(vmEvent);
      } else if (vmEvent.extensionKind === options.timingEvent) {
        collectTimingFromEvent(vmEvent);
      } else if (vmEvent.extensionKind === options.stopEvent) {
        stopWithReason(`VM event ${options.stopEvent}`);
      }
    });

    ws.addEventListener('error', event => {
      reject(new Error(`VM Service WebSocket error: ${event.message || 'unknown error'}`));
    });

    ws.addEventListener('close', () => {
      if (!finished && recordingState) {
        stopWithReason('VM Service connection closed');
      }
      if (stopError) {
        reject(stopError);
      } else {
        resolve(result);
      }
    });
  });
}

function extractVmServiceUri(text) {
  const match = text.match(/(?:Dart VM service is listening on|vmServiceUri['"]?\s*:\s*['"]?)(https?:\/\/[^\s'"}]+)/i);
  return match?.[1] || null;
}

function isFlutterExecutable(command) {
  const executableName = path.basename(String(command || ''));
  return executableName === 'flutter';
}

function isFlutterTestCommand(command) {
  return command.length >= 2 &&
    isFlutterExecutable(command[0]) &&
    command[1] === 'test';
}

function commandHasMachineFlag(command) {
  return command.includes('--machine');
}

function normalizeRunCommand(command) {
  if (!isFlutterTestCommand(command) || commandHasMachineFlag(command)) {
    return command;
  }

  console.error('[simulator-video] adding --machine to flutter test so the VM Service URI is discoverable.');
  return [command[0], command[1], '--machine', ...command.slice(2)];
}

async function runAndWatch(options) {
  if (!options.runCommand.length) {
    throw new Error('Missing command after --. Example: simulator-video run -- flutter run -d booted');
  }

  const runCommand = normalizeRunCommand(options.runCommand);
  const child = spawn(runCommand[0], runCommand.slice(1), {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let watcherStarted = false;
  let watcherPromise = null;

  function handleOutput(chunk, stream) {
    const text = chunk.toString();
    stream.write(text);
    if (watcherStarted) return;
    const vmServiceUri = extractVmServiceUri(text);
    if (!vmServiceUri) return;
    watcherStarted = true;
    watcherPromise = waitForVmServiceRecording({ ...options, vmServiceUri });
  }

  child.stdout.on('data', chunk => handleOutput(chunk, process.stdout));
  child.stderr.on('data', chunk => handleOutput(chunk, process.stderr));

  const exitCode = await new Promise(resolve => {
    child.on('close', resolve);
    child.on('error', error => {
      console.error(`Failed to run command: ${error.message}`);
      resolve(1);
    });
  });

  if (watcherPromise) {
    const result = await watcherPromise;
    if (!result?.started) {
      console.error(`[simulator-video] VM Service was detected, but no recording was captured (${result?.reason || 'unknown reason'}).`);
      process.exitCode = exitCode || 1;
      return;
    }
    analyzeRecordingIfRequested(result, options);
  } else {
    const machineAdvice = isFlutterTestCommand(runCommand)
      ? ' The tool already passed --machine; check Flutter output and device startup.'
      : ' For flutter test, pass --machine or let simulator-video wrap "flutter test" directly.';
    console.error(`No Dart VM Service URI was detected in command output.${machineAdvice}`);
    process.exitCode = exitCode || 1;
    return;
  }

  process.exitCode = exitCode || 0;
}

async function watchAndMaybeAnalyze(options) {
  const result = await waitForVmServiceRecording(options);
  analyzeRecordingIfRequested(result, options);
}

function main() {
  const options = parseArgs(process.argv.slice(2));

  if (!options.command || options.command === 'help') {
    printHelp();
    return;
  }

  if (options.command === 'start') {
    startRecording(options);
    return;
  }

  if (options.command === 'stop') {
    stopRecording();
    return;
  }

  if (options.command === 'status') {
    showStatus();
    return;
  }

  if (options.command === 'analyze') {
    analyzeVideo(options);
    return;
  }

  if (options.command === 'frame-map') {
    frameMapVideo(options);
    return;
  }

  if (options.command === 'capture') {
    return captureAction(options);
  }

  if (options.command === 'watch') {
    return watchAndMaybeAnalyze(options);
  }

  if (options.command === 'run') {
    return runAndWatch(options);
  }

  throw new Error(`Unknown command: ${options.command}`);
}

try {
  Promise.resolve(main()).catch(error => {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  });
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exit(1);
}
