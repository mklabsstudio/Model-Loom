// Video and audio on an AI's own server, like images.js for pictures: the OpenAI-compatible endpoints where
// they exist (/v1/videos, /v1/audio/speech, /v1/audio/transcriptions), Unsloth Studio's own for the rest (saved
// voices, voice cloning, music, audio editing, conversion and separation through /v1/audio/run). Each kind of
// work goes to the AI that does it: a Multi AI team's member with that role first, else an AI whose model or
// server says so.
import fs from 'node:fs';
import path from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { resolveInside } from './workspace.js';
import { waitForSlot } from './pace.js';

// Model names and /v1/models tasks of each kind, for an AI that is not a team member with the role.
export const MEDIA_KINDS = {
  // Names of the model families (local ones and those OpenRouter serves); "nari-labs/dia", not "dia", which is
  // inside "NVIDIA-Nemotron".
  video: { name: 'video', model: /video|wan2|wan-\d|ltx|hunyuanvideo|minimax-h3|hailuo|cogvideo|mochi|sora|veo|kling|seedance|runway/i, task: /video/i, modality: 'video' },
  speech: { name: 'speech', model: /tts|kokoro|speech|voice|piper|xtts|chatterbox|orpheus|vibevoice|cosyvoice|kitten|nari-labs\/dia|fish-audio|elevenlabs\/eleven|heygen-voice|mai-voice/i, task: /speech|tts/i, modality: 'speech' },
  transcription: { name: 'speech recognition', model: /whisper|moonshine|canary|parakeet|stt|asr|transcri|sensevoice|scribe|assemblyai/i, task: /recogni|transcri|asr|stt/i, modality: 'transcription' },
  audio: { name: 'audio', model: /music|ace-?step|stable-audio|musicgen|minimax-music|audio|tts|kokoro|vibevoice/i, task: /audio|music|speech/i },
};

const AUDIO_TYPES = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.webm': 'audio/webm' };
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
// The server under an AI's address: without /v1, and without an endpoint pasted as the address
// (https://openrouter.ai/api/v1/audio/speech is https://openrouter.ai/api).
const ENDPOINT = /\/(audio\/(speech|transcriptions|translations|voices|inputs|run)|videos|images\/(generations|edits)|chat\/completions|completions|embeddings|responses|messages|models)$/;
export const apiRoot = (baseUrl) => baseUrl.trim().replace(/\/+$/, '').replace(ENDPOINT, '').replace(/\/v1$/, '');
const root = apiRoot;
const auth = (apiKey) => (apiKey ? { Authorization: `Bearer ${apiKey}` } : {});
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('stopped'), { name: 'AbortError' })); }, { once: true });
});

// The server's own words for a failed request ("No audio model loaded").
async function failure(response) {
  const body = await response.text().catch(() => '');
  let message = body;
  try {
    const parsed = JSON.parse(body);
    message = parsed.error?.message || parsed.detail?.message || parsed.detail || parsed.message || body;
  } catch {}
  const text = typeof message === 'string' ? message : JSON.stringify(message);
  return new Error(`HTTP ${response.status}${text ? `: ${text.slice(0, 500)}` : ''}`);
}

function writeFile(cwd, file, bytes) {
  const full = resolveInside(cwd, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, bytes);
  return { path: path.relative(cwd, full).split(path.sep).join('/'), bytes: bytes.length };
}

// A project file for a multipart field.
function fileBlob(cwd, file, types) {
  const full = resolveInside(cwd, file);
  const type = types[path.extname(full).toLowerCase()] || 'application/octet-stream';
  return { blob: new Blob([fs.readFileSync(full)], { type }), name: path.basename(full), type, full };
}

// ---------------------------------------------------------------- the calls

// Text to video through the OpenAI videos API: create a job, wait for it, download the MP4.
// Without a size: 960x544, which takes about 2.5 times less than the 1344x768 a server picks itself (MiniMax-H3 on an
// RTX 5080: 9 min against 23 for 5 s). A server that does not take it gets no size and uses its own.
export const VIDEO_SIZE = '960x544';
export const VIDEO_HD = '1344x768';

// seed and negative (negative_prompt) are Unsloth Studio's own fields: a server that refuses them (400/422) gets the
// request again without them, and `unused` names them.
export async function generateVideo({ baseUrl, apiKey, model, prompt, file, seconds, size, firstFrame, seed, negative, cwd, signal, onProgress, limits }) {
  // Checking on the job is a request too: under a requests-per-minute limit it asks at most a third as often.
  const pollMs = Math.max(3000, limits?.requestsPerMinute ? Math.ceil((3 * 60_000) / limits.requestsPerMinute) : 0);
  let extra = { ...(seed != null ? { seed: String(seed) } : {}), ...(negative ? { negative_prompt: negative } : {}) };
  const unused = [];
  const create = (withSize) => {
    const form = new FormData();
    form.append('prompt', prompt);
    if (model) form.append('model', model);
    if (seconds) form.append('seconds', String(seconds));
    if (withSize) form.append('size', withSize);
    for (const [name, value] of Object.entries(extra)) form.append(name, value);
    if (firstFrame) {
      const image = fileBlob(cwd, firstFrame, IMAGE_TYPES);
      form.append('input_reference', image.blob, image.name);
    }
    return fetch(`${root(baseUrl)}/v1/videos`, { method: 'POST', headers: auth(apiKey), body: form, signal });
  };
  let response = await create(size || VIDEO_SIZE);
  if ([400, 422].includes(response.status) && Object.keys(extra).length) {
    const refused = await failure(response);
    const named = Object.keys(extra).filter((name) => refused.message.includes(name));
    if (!named.length && !/extra|unknown|unexpected|not permitted|additional/i.test(refused.message)) throw refused;
    for (const name of named.length ? named : Object.keys(extra)) { unused.push(name === 'negative_prompt' ? 'negative' : name); delete extra[name]; }
    extra = { ...extra };
    response = await create(size || VIDEO_SIZE);
  }
  if (!size && response.status === 400) {
    const refused = await failure(response);
    if (!/size|width|height|resolution/i.test(refused.message)) throw refused;
    response = await create(null);
  }
  if (!response.ok) throw await failure(response);
  let job = await response.json();
  const deadline = Date.now() + 2 * 60 * 60 * 1000;
  while (job.status !== 'completed') {
    if (job.status === 'failed') throw new Error(`the video failed: ${job.error?.message || 'no reason given'}`);
    if (Date.now() > deadline) throw new Error('the video did not finish in 2 hours');
    onProgress?.(job.progress != null ? `video ${job.progress}%` : `video ${job.status}…`);
    await sleep(pollMs, signal);
    response = await fetch(`${root(baseUrl)}/v1/videos/${encodeURIComponent(job.id)}`, { headers: auth(apiKey), signal });
    if (!response.ok) throw await failure(response);
    job = await response.json();
  }
  response = await fetch(`${root(baseUrl)}/v1/videos/${encodeURIComponent(job.id)}/content`, { headers: auth(apiKey), signal });
  if (!response.ok) throw await failure(response);
  const target = file.replace(/\.[a-z0-9]+$/i, '') + '.mp4';
  const saved = [{ ...writeFile(cwd, target, Buffer.from(await response.arrayBuffer())), seconds: job.seconds, size: job.size }];
  saved.unused = unused;
  return saved;
}

// Text to speech (OpenAI /v1/audio/speech); the file's extension picks the format.
export async function generateSpeech({ baseUrl, apiKey, model, text, file, voice, instructions, language, speed, seed, cwd, signal }) {
  const ext = (path.extname(file).slice(1) || 'mp3').toLowerCase();
  const format = ['mp3', 'wav', 'flac', 'opus', 'aac', 'pcm'].includes(ext) ? ext : 'mp3';
  const body = { input: text, response_format: format, ...(model ? { model } : {}), ...(voice ? { voice } : {}), ...(instructions ? { instructions } : {}), ...(language ? { language } : {}), ...(speed ? { speed } : {}), ...(seed != null ? { seed } : {}) };
  const response = await fetch(`${root(baseUrl)}/v1/audio/speech`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth(apiKey) }, body: JSON.stringify(body), signal });
  if (!response.ok) throw await failure(response);
  const target = ext === format ? file : `${file.replace(/\.[a-z0-9]+$/i, '')}.${format}`;
  // The audio itself, as OpenAI sends it; some gateways answer JSON with it in base64.
  if (/json/.test(response.headers.get('content-type') || '')) {
    const json = await response.json();
    const data = json.data?.[0]?.b64_json || json.audio?.data || json.audio || json.audio_base64 || json.b64_json;
    if (typeof data !== 'string') throw new Error(`the server answered without audio: ${JSON.stringify(json).slice(0, 300)}`);
    return [writeFile(cwd, target, Buffer.from(data, 'base64'))];
  }
  return [writeFile(cwd, target, Buffer.from(await response.arrayBuffer()))];
}

// Unsloth Studio's own speech recognizer when none is named: the loaded one, else a downloaded one. Studio's
// default (Whisper "small") is often not downloaded, and then it refuses instead of using another.
async function studioRecognizer({ baseUrl, apiKey, signal }) {
  try {
    const response = await fetch(`${root(baseUrl)}/api/inference/audio/stt/status`, { headers: auth(apiKey), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000) });
    if (!response.ok) return undefined;
    const engines = Object.values(await response.json()).filter((engine) => engine && typeof engine === 'object');
    const repo = (id) => typeof id === 'string' && id.includes('/');
    return engines.map((e) => e.loaded_model).find(repo) || engines.flatMap((e) => e.downloaded_models || []).find(repo);
  } catch {
    return undefined;
  }
}

const clock = (s) => {
  const ms = Math.round((s % 1) * 1000);
  const t = Math.floor(s);
  return `${String(Math.floor(t / 3600)).padStart(2, '0')}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}:${String(t % 60).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
};

// Speech to text (OpenAI /v1/audio/transcriptions). With timestamps it asks for segments; saveTo writes the
// text, or subtitles for a .srt file.
export async function transcribeAudio({ baseUrl, apiKey, model, audio, language, timestamps, saveTo, cwd, signal }) {
  model ||= await studioRecognizer({ baseUrl, apiKey, signal });
  const source = fileBlob(cwd, audio, AUDIO_TYPES);
  const form = new FormData();
  form.append('file', source.blob, source.name);
  if (model) form.append('model', model);
  if (language) form.append('language', language);
  const wantSegments = timestamps || /\.srt$/i.test(saveTo || '');
  form.append('response_format', wantSegments ? 'verbose_json' : 'json');
  const response = await fetch(`${root(baseUrl)}/v1/audio/transcriptions`, { method: 'POST', headers: auth(apiKey), body: form, signal });
  if (!response.ok) throw await failure(response);
  const result = await response.json();
  const segments = (result.segments || []).map((s) => ({ start: s.start, end: s.end, text: String(s.text || '').trim() }));
  let saved = null;
  if (saveTo) {
    const text = /\.srt$/i.test(saveTo) && segments.length
      ? segments.map((s, i) => `${i + 1}\n${clock(s.start)} --> ${clock(s.end)}\n${s.text}\n`).join('\n')
      : String(result.text || '');
    saved = writeFile(cwd, saveTo, Buffer.from(text, 'utf8'));
  }
  return { text: String(result.text || ''), language: result.language, duration: result.duration, segments, saved };
}

// Unsloth Studio: a project audio file stored on the server for the audio workflows and voices.
async function uploadAudio({ baseUrl, apiKey, cwd, file, signal }) {
  const source = fileBlob(cwd, file, AUDIO_TYPES);
  const response = await fetch(`${root(baseUrl)}/v1/audio/inputs?name=${encodeURIComponent(source.name)}`, {
    method: 'POST', headers: { 'Content-Type': source.type, 'X-Filename': source.name, ...auth(apiKey) }, body: fs.readFileSync(source.full), signal,
  });
  if (response.status === 404) throw new Error('this server has no Unsloth Studio audio API (voices, cloning, editing and music need Unsloth Studio)');
  if (!response.ok) throw await failure(response);
  return (await response.json()).id;
}

// A saved voice from a sample recording (voice cloning): it can then speak any text in generate_speech.
// The transcript must be what the recording says: cloning models (Qwen3-TTS Base) read it as the words of the
// reference, and with other words (the text to be spoken later) they never stop, 10 minutes of noise for one
// sentence. Without one, the server's own speech recognition writes it, as Unsloth Studio's Clone does.
export async function createVoice({ baseUrl, apiKey, cwd, sample, name, transcript, language, signal }) {
  if (!transcript) {
    try {
      transcript = (await transcribeAudio({ baseUrl, apiKey, audio: sample, language, cwd, signal })).text.trim();
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error(`could not transcribe the recording to clone it (${error.message}). Ask the user what is said in the recording and call create_voice again with recording_says, or download a speech recognition model in Unsloth Studio.`);
    }
    if (!transcript) throw new Error('the recording has no speech the server could recognize; ask the user for a clean recording of one speaker, or what it says (recording_says).');
  }
  const inputId = await uploadAudio({ baseUrl, apiKey, cwd, file: sample, signal });
  const response = await fetch(`${root(baseUrl)}/v1/audio/voices`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...auth(apiKey) },
    body: JSON.stringify({ source: { input_id: inputId }, name, ...(transcript ? { transcript } : {}), ...(language ? { language } : {}) }), signal,
  });
  if (!response.ok) throw await failure(response);
  return response.json();
}

// The voice to send: a saved voice's id for its id or its name (models write either); a voice that is not saved
// (any more) is refused here, because Unsloth Studio answers that with "speaks in a voice cloned from a recording.
// Open Clone and add one" and the model reads it as a broken server. Any other name is a speaker of the model.
export async function savedVoice({ baseUrl, apiKey, voice, signal }) {
  if (!voice) return voice;
  let voices;
  try {
    voices = await listVoices({ baseUrl, apiKey, signal });
  } catch {
    return voice;                                   // no saved voices on this server: the model's own speakers
  }
  const wanted = voice.trim().toLowerCase();
  const found = voices.find((v) => v.id === voice) || voices.find((v) => String(v.name).toLowerCase() === wanted);
  if (found) return found.id;
  if (/^[0-9a-f]{32}$/i.test(voice)) {
    const saved = voices.length ? ` Saved voices: ${voices.map((v) => `${v.name} (id ${v.id})`).join(', ')}.` : ' There are no saved voices.';
    throw new Error(`the voice ${voice} is not saved on this server (deleted, or saved on another one).${saved} To speak in the voice of a recording, call create_voice with it first and use the id it returns.`);
  }
  return voice;
}

export async function listVoices({ baseUrl, apiKey, signal }) {
  const response = await fetch(`${root(baseUrl)}/v1/audio/voices`, { headers: auth(apiKey), signal });
  if (response.status === 404) throw new Error('this server has no saved voices (Unsloth Studio only)');
  if (!response.ok) throw await failure(response);
  return (await response.json()).voices || [];
}

// Unsloth Studio's audio workflows (/v1/audio/run): music (song or sound effect, also editing a song), speak in a
// cloned voice, edit what a recording says or how, convert a voice, separate into stems. Every clip it returns
// is saved as <path>-<role or n>.<ext>.
export async function audioWorkflow({ baseUrl, apiKey, model, workflow, file, source, reference, text, referenceText, lyrics, instructions, mode, durationS, instrumental, edit, convert, language, seed, options, cwd, signal }) {
  const inputs = {};
  if (source) inputs.source = { input_id: await uploadAudio({ baseUrl, apiKey, cwd, file: source, signal }) };
  if (reference) inputs.reference = /^[\w-]{6,}$/.test(reference) && !/\.\w+$/.test(reference)
    ? { voice_id: reference }                                       // a saved voice id
    : { input_id: await uploadAudio({ baseUrl, apiKey, cwd, file: reference, signal }) };
  if (referenceText) inputs.reference_text = referenceText;
  const body = {
    workflow, ...(model ? { model } : {}), ...(text ? { text } : {}), ...(lyrics ? { lyrics } : {}), ...(instructions ? { instructions } : {}),
    ...(mode ? { mode } : {}), ...(durationS ? { duration_s: durationS } : {}), ...(instrumental != null ? { instrumental } : {}),
    ...(language ? { language } : {}), ...(edit ? { edit } : {}), ...(convert ? { convert } : {}), ...(Object.keys(inputs).length ? { inputs } : {}),
    ...(seed != null ? { seed } : {}), ...(options && Object.keys(options).length ? { options } : {}),
  };
  const response = await fetch(`${root(baseUrl)}/v1/audio/run`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth(apiKey) }, body: JSON.stringify(body), signal });
  if (response.status === 404) throw new Error('this server has no Unsloth Studio audio workflows (music, editing, conversion and separation need Unsloth Studio)');
  if (!response.ok) throw await failure(response);
  const result = await response.json();
  const stem = file.replace(/\.[a-z0-9]+$/i, '');
  const saved = [];
  const clips = result.clips || [];
  for (const [i, clip] of clips.entries()) {
    const answer = await fetch(new URL(clip.url, `${root(baseUrl)}/`), { headers: auth(apiKey), signal });
    if (!answer.ok) throw await failure(answer);
    const type = answer.headers.get('content-type') || '';
    const ext = Object.entries(AUDIO_TYPES).find(([, t]) => type.includes(t.split('/')[1]))?.[0] || '.wav';
    const name = clips.length === 1 ? `${stem}${ext}` : `${stem}-${(clip.role || String(i + 1)).replace(/[^\w-]+/g, '-')}${ext}`;
    saved.push({ ...writeFile(cwd, name, Buffer.from(await answer.arrayBuffer())), seconds: clip.duration_s });
  }
  if (!saved.length && result.audio?.data) saved.push(writeFile(cwd, `${stem}.wav`, Buffer.from(result.audio.data, 'base64')));
  if (!saved.length) throw new Error(`the server returned no audio${result.warnings?.length ? `: ${result.warnings.join('; ')}` : ''}`);
  return { saved, warnings: result.warnings || [], ignored: result.ignored_options || [] };
}

// ---------------------------------------------------------------- choosing the AI

// The id of a model of this kind on the AI's server (/v1/models lists each with its task, as Unsloth Studio does):
// the AI's own model when it is one, else another one loaded there.
// A model of this kind on the server: Unsloth Studio gives each model a task; OpenRouter lists speech, speech
// recognition and video models only when asked for that output (?output_modalities=speech), other servers
// ignore the question.
async function serverModel(source, kind) {
  try {
    const { modality } = MEDIA_KINDS[kind];
    const response = await fetch(`${root(source.baseUrl)}/v1/models${modality ? `?output_modalities=${modality}` : ''}`, { headers: auth(source.apiKey), signal: AbortSignal.timeout(6000) });
    if (!response.ok) return null;
    const models = ((await response.json()).data || []).filter((m) => MEDIA_KINDS[kind].task.test(m.task || '') || (modality && m.architecture?.output_modalities?.includes(modality)));
    return (models.find((m) => m.id === source.model) || models[0])?.id || null;
  } catch {
    return null;
  }
}

// The server's own id for the AI's model. Unsloth Studio serves a model only by its full id
// ("unsloth/orpheus-3b-0.1-ft-GGUF"); a shorter name from Settings → AI ("orpheus-3b-0.1-ft-GGUF", the name Studio
// shows) is refused as another, unloaded model. Matched without the organization, the GGUF file and case.
const bare = (id) => String(id || '').toLowerCase().replace(/:.*$/, '').replace(/^.*\//, '');
export async function serverModelId(source) {
  if (!source.model) return source.model;
  try {
    const response = await fetch(`${root(source.baseUrl)}/v1/models`, { headers: auth(source.apiKey), signal: AbortSignal.timeout(4000) });
    if (!response.ok) return source.model;
    const models = (await response.json()).data || [];
    if (models.some((m) => m.id === source.model)) return source.model;
    const wanted = bare(source.model);
    const same = models.filter((m) => bare(m.id) === wanted || bare(m.display_name) === wanted);
    return (same.find((m) => m.loaded) || same[0])?.id || source.model;
  } catch {
    return source.model;
  }
}

// An AI's requests-per-minute limit (Settings → AI → Limits) holds a media request back like a chat one: the
// same count for the AI, shared with its chats (pace.js).
export async function paced(source, signal, progress) {
  const perMinute = source.limits?.requestsPerMinute;
  if (!perMinute) return;
  await waitForSlot(source.id, perMinute, (ms) => progress?.(source.name, `waiting ${Math.ceil(ms / 1000)}s: the limit is ${perMinute} requests a minute`), signal);
}

// The media tools of a chat. sources() → the AIs with a Base URL; preferred: { kind: [AI ids] } from a team.
export class MediaTool {
  // onRequest(source id, ok): each request this tool sent to a media server, when it ends.
  constructor({ cwd, sources, preferred = {}, progress, onRequest }) {
    this.cwd = cwd;
    this.onRequest = onRequest || (() => {});
    this.sources = sources;
    this.preferred = preferred;
    this.progress = progress || (() => {});
    this.running = new Set();
    this.found = {};
  }

  isSource(kind, source) {
    return (this.preferred[kind] || []).includes(source.id) || MEDIA_KINDS[kind].model.test(source.model || '') || source.id === this.found[kind]?.id;
  }

  // A named AI only when it does this kind of work (models name their own chat model); else the chat's one.
  async pick(kind, name) {
    const sources = this.sources();
    if (name) {
      const wanted = name.trim().toLowerCase();
      const named = sources.find((s) => s.name.toLowerCase() === wanted) || sources.find((s) => s.model?.toLowerCase() === wanted);
      if (named && this.isSource(kind, named)) return named;
    }
    const preferred = (this.preferred[kind] || []).map((id) => sources.find((s) => s.id === id)).find(Boolean);
    if (preferred) return preferred;
    if (this.found[kind] && sources.some((s) => s.id === this.found[kind].id)) return this.found[kind];
    let found = sources.find((s) => MEDIA_KINDS[kind].model.test(s.model || ''));
    for (const source of found ? [] : sources) {
      const model = await serverModel(source, kind);
      if (model) { found = { ...source, model }; break; }
    }
    if (!found) throw new Error(`No ${MEDIA_KINDS[kind].name} model found among the AIs in Settings → AI. Add the server (e.g. Unsloth Studio) as an AI with its Base URL, key and the model's name, or give a Multi AI member the role.`);
    this.found[kind] = found;
    return found;
  }

  async run(kind, ai, label, work) {
    const source = await this.pick(kind, ai);
    const controller = new AbortController();
    this.running.add(controller);
    this.progress(source.name, `${label}…`);
    try {
      await paced(source, controller.signal, this.progress);
      let model = await serverModelId(source);
      // A speech model's name makes the server refuse the transcription (422): the server's own recognizer then.
      if (kind === 'transcription' && !MEDIA_KINDS.transcription.model.test(model || '')) model = undefined;
      const result = await work({ ...source, model }, controller.signal, (text) => this.progress(source.name, text));
      this.onRequest(source.id, true);
      return { source, result };
    } catch (error) {
      if (error.name !== 'AbortError') this.onRequest(source.id, false);
      if (/^(HTTP \d|fetch failed|this server|the server|the voice)/.test(error.message)) error.message = `${source.name} (${root(source.baseUrl)}): ${error.message}`;
      throw error;
    } finally {
      this.running.delete(controller);
      this.progress(source.name, '');
    }
  }

  abort() {
    for (const controller of this.running) controller.abort();
  }

  names(kind) {
    return this.sources().filter((s) => this.isSource(kind, s)).map((s) => s.name);
  }

  mcpServer({ names } = {}) {
    const text = (value) => ({ content: [{ type: 'text', text: value }] });
    const files = (saved) => saved.map((f) => `- ${f.path} (${[f.seconds && `${f.seconds}s`, f.size, `${Math.round(f.bytes / 1024)} KB`].filter(Boolean).join(', ')})`);
    const safely = (work) => async (args) => {
      try {
        return await work(args);
      } catch (error) {
        const message = error.name === 'AbortError' ? 'stopped' : error.name === 'TimeoutError' ? 'the server did not answer in time' : error.message;
        return { content: [{ type: 'text', text: `Failed: ${message}` }], isError: true };
      }
    };
    const aiArg = (kind) => z.string().optional().describe(`Usually omit: the chat's ${MEDIA_KINDS[kind].name} model is used${this.names(kind).length > 1 ? ` (${this.names(kind).join(', ')})` : ''}; never the name of a chat model`);
    const by = (source) => `${source.name}${source.model ? ` (${source.model})` : ''}`;
    return createSdkMcpServer({
      name: 'media',
      alwaysLoad: true,
      version: '1.0.0',
      instructions: 'Video and audio with the models in Settings → AI: video generation, speech (text to speech, voices, voice cloning), speech recognition, music and audio editing. Files are saved in the project folder; use the returned paths exactly.',
      tools: [
        tool('generate_video',
          `Generate a video (MP4, often with sound) from a text prompt, optionally starting from an image of the project, and save it in the project. Slow: tell the user before the call that it takes several minutes (a 5 s clip about 10 min at the default ${VIDEO_SIZE}, about 25 min in HD). Write a full shot description: subject, action, camera, style, sound.`,
          {
            prompt: z.string().describe('What happens in the video, camera and style; sound or speech if the model makes audio'),
            path: z.string().describe('Where to save it in the project, e.g. assets/video/intro.mp4'),
            seconds: z.number().optional().describe('Length in seconds (the model rounds it to what it supports)'),
            size: z.string().optional().describe(`Omit for ${VIDEO_SIZE} (the fast default). ${VIDEO_HD} only when the user asks for HD or high quality (about 2.5 times slower); vertical: 544x960`),
            first_frame: z.string().optional().describe('An image of the project the video starts from (image to video)'),
            seed: z.number().int().optional().describe('Omit for a random one. The same seed and prompt repeat a clip on the same server; a new seed with the same prompt is a variation'),
            negative: z.string().optional().describe('What to keep out (e.g. "morphing, flicker, extra limbs, on-screen text"), for models that take a negative prompt'),
            ai: aiArg('video'),
          },
          safely(async (args) => {
            const { source, result } = await this.run('video', args.ai, 'generating a video', (s, signal, onProgress) => generateVideo({
              ...s, prompt: args.prompt, file: args.path, seconds: args.seconds, size: args.size, firstFrame: args.first_frame, seed: args.seed, negative: args.negative, cwd: this.cwd, signal, onProgress,
            }));
            return text([`Video by ${by(source)}, saved:`, ...files(result),
              ...(result.unused?.length ? [`The server did not take: ${result.unused.join(', ')} (the clip was made without them)`] : []),
              '', 'Use this path where the video should appear (e.g. <video src="..." controls>).'].join('\n'));
          })),
        tool('generate_speech',
          'Turn text into speech and save the audio in the project (the extension picks the format: .mp3, .wav, .flac, .opus, .aac). voice: a saved voice id (see list_voices / create_voice) or a speaker of the model.',
          {
            text: z.string().describe('What to say'),
            path: z.string().describe('Where to save it, e.g. assets/audio/greeting.mp3'),
            voice: z.string().optional().describe('A saved voice id or a built-in speaker name; omit for the model\'s default'),
            instructions: z.string().optional().describe('Tone, emotion or delivery, for models that take it'),
            language: z.string().optional().describe('Language hint, e.g. uk, en'),
            speed: z.number().optional().describe('Speech rate, 1 = normal'),
            seed: z.number().int().optional().describe('Repeat the same take (models that take a seed); omit for a new one'),
            ai: aiArg('speech'),
          },
          safely(async (args) => {
            const { source, result } = await this.run('speech', args.ai, 'speaking', async (s, signal) => generateSpeech({
              ...s, text: args.text, file: args.path, voice: await savedVoice({ ...s, voice: args.voice, signal }), instructions: args.instructions, language: args.language, speed: args.speed, seed: args.seed, cwd: this.cwd, signal,
            }));
            return text([`Speech by ${by(source)}, saved:`, ...files(result)].join('\n'));
          })),
        tool('transcribe_audio',
          'Turn speech in an audio file of the project into text (speech recognition). save_to writes the text, or subtitles when it ends in .srt.',
          {
            audio: z.string().describe('The audio file in the project'),
            language: z.string().optional().describe('Language hint, e.g. uk'),
            timestamps: z.boolean().optional().describe('Return timed segments'),
            save_to: z.string().optional().describe('Optional file for the result: .txt or .srt'),
            ai: aiArg('transcription'),
          },
          safely(async (args) => {
            const { source, result } = await this.run('transcription', args.ai, 'listening', (s, signal) => transcribeAudio({
              ...s, audio: args.audio, language: args.language, timestamps: args.timestamps, saveTo: args.save_to, cwd: this.cwd, signal,
            }));
            const segments = args.timestamps ? result.segments.slice(0, 200).map((seg) => `[${seg.start.toFixed(1)}–${seg.end.toFixed(1)}] ${seg.text}`) : [];
            return text([`Transcript of ${args.audio} by ${by(source)}${result.language ? ` (${result.language})` : ''}:`, '', result.text, ...(segments.length ? ['', ...segments] : []),
              ...(result.saved ? ['', 'Saved:', `- ${result.saved.path} (${Math.round(result.saved.bytes / 1024)} KB)`] : [])].join('\n'));
          })),
        tool('create_voice',
          'Clone a voice: save a voice from a short clean recording of one speaker (5–30 s) in the project; what it says is transcribed on the server. Returns its id: then call generate_speech with voice = that id and the text to speak. Unsloth Studio only.',
          {
            sample: z.string().describe('The recording in the project'),
            name: z.string().describe('A name for the voice'),
            recording_says: z.string().optional().describe('Only when the user gave word for word what is said IN THE RECORDING. Never the text the voice should speak later. Usually omit: the recording is transcribed on the server'),
            language: z.string().optional(),
            ai: aiArg('speech'),
          },
          safely(async (args) => {
            const { source, result } = await this.run('speech', args.ai, 'saving the voice', (s, signal) => createVoice({
              ...s, cwd: this.cwd, sample: args.sample, name: args.name, transcript: args.recording_says, language: args.language, signal,
            }));
            return text([`Voice "${result.name}" saved on ${by(source)}: id ${result.id} (${result.duration_s ?? '?'} s). Use voice: "${result.id}" in generate_speech.`,
              `The recording says: "${result.transcript}"`].join('\n'));
          })),
        tool('list_voices',
          'List the saved (cloned) voices on the speech server, with their ids. Unsloth Studio only.',
          { ai: aiArg('speech') },
          safely(async (args) => {
            // Saved voices are Unsloth Studio's; elsewhere (OpenRouter, OpenAI) the model's own voices are used.
            const { source, result } = await this.run('speech', args.ai, 'reading voices', (s, signal) => listVoices({ ...s, signal }).catch((error) => {
              if (/no saved voices/.test(error.message)) return null;
              throw error;
            }));
            if (!result) return text(`${by(source)} has no saved voices (that is an Unsloth Studio feature). Call generate_speech without voice for the model's default voice, or with a voice name the model knows.`);
            return text(result.length ? [`Voices on ${by(source)}:`, ...result.map((v) => `- ${v.name}: id ${v.id} (${v.duration_s} s${v.language ? `, ${v.language}` : ''})`)].join('\n') : `No saved voices on ${by(source)}. create_voice saves one.`);
          })),
        tool('audio_workflow',
          [
            'Music and audio editing on Unsloth Studio; every clip it makes is saved in the project. workflow:',
            '- music: a song (mode song, with lyrics and a style in instructions) or a sound effect (mode sfx), duration_s; with source and edit.action (repaint, extend, cover, continue, inpaint, restyle) it changes an existing song.',
            '- clone: speak text in the voice of reference (a recording in the project, or a saved voice id).',
            '- edit: change what source says (edit.mode words, with edit.markup) or how (edit.mode delivery, edit.speed / edit.pitch_steps / edit.instructions).',
            '- convert: turn source into the voice of reference, speech or singing (convert.mode).',
            '- separate: split source into stems (voice, music…).',
          ].join('\n'),
          {
            workflow: z.enum(['music', 'clone', 'edit', 'convert', 'separate']),
            path: z.string().describe('Where to save the result, e.g. assets/audio/theme.mp3 (several clips: theme-<part>.wav …)'),
            source: z.string().optional().describe('The audio of the project to work on (edit, convert, separate, music edits)'),
            reference: z.string().optional().describe('A recording of the project or a saved voice id (clone, convert)'),
            reference_text: z.string().optional().describe('What is said in reference'),
            text: z.string().optional().describe('clone: what to say'),
            lyrics: z.string().optional().describe('music: the song text'),
            instructions: z.string().optional().describe('music: style, instruments, mood, tempo; edit: what to change'),
            mode: z.enum(['song', 'sfx', 'edit']).optional().describe('music: song, sfx (sound effect) or edit'),
            duration_s: z.number().optional().describe('music: length in seconds'),
            instrumental: z.boolean().optional().describe('music: no vocals'),
            edit: z.record(z.string(), z.any()).optional().describe('edit: {mode: words|delivery, markup, speed, pitch_steps, instructions}; music edits: {action, ranges: [{start_s, end_s}], strength, extend_s}'),
            convert: z.record(z.string(), z.any()).optional().describe('convert: {mode: speech|singing, pitch, pitch_auto, style}'),
            language: z.string().optional(),
            seed: z.number().int().optional().describe('Repeat a take; omit for a new one'),
            options: z.record(z.string(), z.any()).optional().describe('Per-model options of the loaded model, e.g. music: {bpm: 96, keyscale: "A minor", timesignature: "4/4"}; the server reports the names it ignores'),
            ai: aiArg('audio'),
          },
          safely(async (args) => {
            const { source, result } = await this.run('audio', args.ai, `${args.workflow}`, (s, signal) => audioWorkflow({
              ...s, workflow: args.workflow, file: args.path, source: args.source, reference: args.reference, text: args.text, referenceText: args.reference_text,
              lyrics: args.lyrics, instructions: args.instructions, mode: args.mode, durationS: args.duration_s, instrumental: args.instrumental,
              edit: args.edit, convert: args.convert, language: args.language, seed: args.seed, options: args.options, cwd: this.cwd, signal,
            }));
            return text([`${args.workflow} by ${by(source)}, saved:`, ...files(result.saved),
              ...(result.warnings.length ? ['', `Warnings: ${result.warnings.join('; ')}`] : []),
              ...(result.ignored.length ? [`Ignored options: ${result.ignored.join(', ')}`] : [])].join('\n'));
          })),
      ].filter(definition => !names || names.includes(definition.name)),
    });
  }
}
