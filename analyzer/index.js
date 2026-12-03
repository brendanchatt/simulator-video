import fs from 'fs';
import { execSync } from 'child_process';
import path from 'path';
import { loadEnv } from './load_env.js';

loadEnv();

// Get video path from command line arguments
const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('Usage: node index.js <path_to_video.mp4> [--manifest path] [--image path] [--timing path] [--prompt text|--prompt-file path]');
  process.exit(1);
}

const videoPath = path.resolve(args[0]);
if (!fs.existsSync(videoPath)) {
  console.error(`Error: File not found: ${videoPath}`);
  process.exit(1);
}

console.log(`Reading video file: ${videoPath}...`);
const ext = path.extname(videoPath).toLowerCase();
const videoMimeType = ext === '.mov' ? 'video/quicktime' : 'video/mp4';
const videoData = fs.readFileSync(videoPath);
const base64Data = videoData.toString('base64');

function argValue(flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1];
}

function argValues(flag) {
  const values = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1]) {
      values.push(args[i + 1]);
      i += 1;
    }
  }
  return values;
}

function imageMimeType(filePath) {
  const imageExt = path.extname(filePath).toLowerCase();
  if (imageExt === '.jpg' || imageExt === '.jpeg') return 'image/jpeg';
  if (imageExt === '.png') return 'image/png';
  if (imageExt === '.webp') return 'image/webp';
  throw new Error(`Unsupported image type for ${filePath}. Use jpg, png, or webp.`);
}

function readInlineImagePart(filePath) {
  const resolvedPath = path.resolve(filePath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Image file not found: ${resolvedPath}`);
  }
  return {
    inlineData: {
      mimeType: imageMimeType(resolvedPath),
      data: fs.readFileSync(resolvedPath).toString('base64')
    }
  };
}

const promptArgIndex = args.indexOf('--prompt');
const promptPathArgIndex = args.indexOf('--prompt-file');
const promptTextFromArg = argValue('--prompt');
const promptTextFromFile = promptPathArgIndex === -1
  ? null
  : fs.readFileSync(path.resolve(args[promptPathArgIndex + 1]), 'utf8');
const manifestPath = argValue('--manifest');
const timingPath = argValue('--timing');
const imagePaths = argValues('--image');
const imageParts = imagePaths.map(readInlineImagePart);
const manifestText = manifestPath
  ? fs.readFileSync(path.resolve(manifestPath), 'utf8')
  : null;
const timingText = timingPath
  ? fs.readFileSync(path.resolve(timingPath), 'utf8')
  : null;

const basePromptText = promptTextFromArg || promptTextFromFile || `You are reviewing a screen recording of a Flutter app captured during a focused debugging action.

The recording should contain only the relevant interaction window, not app launch or unrelated navigation.

If contact sheets and a frame manifest are included, use them as the primary evidence for animation/flicker timing because the video model path may sample video sparsely. Use the original video for broader context.

## What to inspect
- Visual glitches, flicker, duplicate controls, stale highlights, incorrect state, jank, clipping, or layout overflow.
- Whether the UI response matches the apparent user/action intent.
- Whether gesture speed appears realistic for the issue being tested; flag analysis uncertainty if the recording shows an artificially slow drag or scroll that may hide an animation bug.
- Whether transitions and animations complete cleanly.
- Whether text and controls remain visible, stable, and correctly aligned.
- Any mismatch between before/after state that suggests state desynchronization.

## Report format
1. **Summary** — one-sentence visual verdict about the recording, not a test pass/fail result.
2. **Defects** — each with: timestamp (MM:SS), severity (critical/major/minor), what you saw, expected behavior.
3. **Suspected causes** — only if visually obvious.
4. **Clean areas** — what worked well.

Scrutinize frame-to-frame for brief flickers of 1-3 frames. Do not dismiss subtle glitches as smooth if you see intermittent duplication, lag, clipping, or state desync.

If truly flawless, say so explicitly and list what you verified.`;

const promptText = manifestText
  ? `${basePromptText}

## Frame manifest

The following JSON maps contact-sheet tiles and extracted frames to timestamps:

\`\`\`json
${manifestText}
\`\`\``
  : basePromptText;

const promptTextWithTiming = timingText
  ? `${promptText}

## Flutter frame timing

The following JSON was emitted by the Flutter app during the same marked recording window. Use it as supporting performance evidence; the video and frame maps remain the primary visual evidence.

\`\`\`json
${timingText}
\`\`\``
  : promptText;

function printModelAnalysis(source, text) {
  console.log(`\n=== Model Analysis (${source}) ===\n`);
  console.log('The reply from the model:');
  console.log('This is model-generated visual analysis, not canonical fact. Treat it as a review hypothesis to verify against the video, logs, tests, and source code.\n');
  console.log(text);
  console.log('\n====================================\n');
}

const requestBody = {
  contents: [
    {
      role: 'user',
      parts: [
        {
          inlineData: {
            mimeType: videoMimeType,
            data: base64Data
          }
        },
        ...imageParts,
        {
          text: promptTextWithTiming
        }
      ]
    }
  ]
};

const apiKey = process.env.GEMINI_API_KEY;

if (apiKey) {
  // Method 1: Google AI Studio (Free API Key)
  console.log('Using Gemini API Key from environment...');

  const stats = fs.statSync(videoPath);
  const fileSizeMb = stats.size / (1024 * 1024);

  if (fileSizeMb < 4) {
    console.log(`Video size is ${fileSizeMb.toFixed(2)}MB (< 4MB). Sending inline via base64...`);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${apiKey}`;

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody)
      });

      const json = await response.json();
      if (json.error) {
        console.error('API Error:', JSON.stringify(json.error, null, 2));
        process.exit(1);
      }

      const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) {
        console.error('Error: No response text found in response:', JSON.stringify(json, null, 2));
        process.exit(1);
      }

      printModelAnalysis('AI Studio', text);
    } catch (error) {
      console.error('Network Error:', error);
      process.exit(1);
    }
  } else {
    console.log(`Video size is ${fileSizeMb.toFixed(2)}MB (>= 4MB). Uploading via Gemini File API...`);

    // Construct the multipart body payload
    const boundary = "------MultipartBoundary" + Math.random().toString(36).substring(2);
    const metadataPart = JSON.stringify({ file: { displayName: path.basename(videoPath) } });

    const bodyParts = [
      `--${boundary}\r\n`,
      `Content-Type: application/json\r\n\r\n`,
      `${metadataPart}\r\n`,
      `--${boundary}\r\n`,
      `Content-Type: ${videoMimeType}\r\n\r\n`,
      fs.readFileSync(videoPath),
      `\r\n--${boundary}--\r\n`
    ];

    const bodyBuffer = Buffer.concat(bodyParts.map(part => typeof part === 'string' ? Buffer.from(part) : part));
    const uploadUrl = `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${apiKey}`;

    try {
      const uploadResponse = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          'X-Goog-Upload-Protocol': 'multipart',
          'Content-Type': `multipart/related; boundary=${boundary}`,
          'Content-Length': bodyBuffer.length.toString()
        },
        body: bodyBuffer
      });

      const uploadJson = await uploadResponse.json();
      if (uploadJson.error) {
        console.error('File Upload Error:', JSON.stringify(uploadJson.error, null, 2));
        process.exit(1);
      }

      const fileUri = uploadJson.file?.uri;
      const fileResourceName = uploadJson.file?.name;
      if (!fileUri) {
        console.error('Upload failed, no file URI returned:', JSON.stringify(uploadJson, null, 2));
        process.exit(1);
      }

      console.log(`File uploaded successfully. URI: ${fileUri}`);
      console.log('Waiting for Gemini to finish processing the uploaded video...');

      const pollUrl = `https://generativelanguage.googleapis.com/v1beta/${fileResourceName}?key=${apiKey}`;
      const pollDeadline = Date.now() + 5 * 60 * 1000;
      let fileState = uploadJson.file?.state ?? 'PROCESSING';
      while (fileState !== 'ACTIVE') {
        if (Date.now() > pollDeadline) {
          console.error(`Timed out waiting for file to become ACTIVE (last state: ${fileState})`);
          process.exit(1);
        }
        if (fileState === 'FAILED') {
          console.error('File processing failed on Gemini:', JSON.stringify(uploadJson.file, null, 2));
          process.exit(1);
        }
        await new Promise(resolve => setTimeout(resolve, 5000));
        const pollResponse = await fetch(pollUrl);
        const pollJson = await pollResponse.json();
        if (pollJson.error) {
          console.error('File poll error:', JSON.stringify(pollJson.error, null, 2));
          process.exit(1);
        }
        fileState = pollJson.state;
        console.log(`  file state: ${fileState}`);
      }

      console.log('Sending analysis request to Gemini...');
      const requestBodyWithFile = {
        contents: [
          {
            role: 'user',
            parts: [
              {
                fileData: {
                  mimeType: videoMimeType,
                  fileUri: fileUri
                }
              },
              ...imageParts,
              {
                text: promptTextWithTiming
              }
            ]
          }
        ]
      };

      const analyzeUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${apiKey}`;

      const analyzeResponse = await fetch(analyzeUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBodyWithFile)
      });

      const analyzeJson = await analyzeResponse.json();
      if (analyzeJson.error) {
        console.error('API Error during analysis:', JSON.stringify(analyzeJson.error, null, 2));
      } else {
        const text = analyzeJson.candidates?.[0]?.content?.parts?.[0]?.text;
        printModelAnalysis('AI Studio via File API', text || JSON.stringify(analyzeJson, null, 2));
      }

      // Clean up uploaded file
      console.log(`Cleaning up uploaded file ${fileResourceName} from Gemini...`);
      await fetch(`https://generativelanguage.googleapis.com/v1beta/${fileResourceName}?key=${apiKey}`, {
        method: 'DELETE'
      });
      console.log('Cleanup complete.');
    } catch (error) {
      console.error('Error during File API execution:', error);
      process.exit(1);
    }
  }
} else {
  // Method 2: Vertex AI (GCP Project Fallback)
  console.log('No GEMINI_API_KEY environment variable found. Falling back to Vertex AI via gcloud...');

  console.log('Obtaining Google Cloud access token via gcloud...');
  let token;
  try {
    token = execSync('gcloud auth print-access-token').toString().trim();
  } catch (error) {
    console.error('Error: Failed to obtain access token. Make sure "gcloud auth login" has been run.');
    process.exit(1);
  }

  console.log('Obtaining Google Cloud project ID...');
  let projectId = (process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || '').trim();
  if (!projectId) {
    try {
      projectId = execSync('gcloud config get-value project', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch {
      projectId = '';
    }
  }
  if (!projectId || projectId === '(unset)') {
    console.error('Error: Set GOOGLE_CLOUD_PROJECT or configure your own project with "gcloud config set project YOUR_PROJECT_ID".');
    process.exit(1);
  }
  console.log(`Using GCP Project ID: ${projectId}`);

  // In Vertex AI, the correct model ID for Gemini 1.5 Flash is 'gemini-1.5-flash'
  const url = `https://us-central1-aiplatform.googleapis.com/v1/projects/${projectId}/locations/us-central1/publishers/google/models/gemini-1.5-flash:generateContent`;

  console.log('Sending video to Vertex AI Gemini 1.5 Flash for analysis...');

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(requestBody)
    });

    const json = await response.json();
    if (json.error) {
      console.error('API Error:', JSON.stringify(json.error, null, 2));
      process.exit(1);
    }

    const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) {
      console.error('Error: No response text found in response:', JSON.stringify(json, null, 2));
      process.exit(1);
    }

    printModelAnalysis('Vertex AI', text);
  } catch (error) {
    console.error('Network Error:', error);
    process.exit(1);
  }
}
