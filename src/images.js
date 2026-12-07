// Image generation on an AI's own server: POST {baseUrl}/v1/images/generations, the OpenAI images API that
// Unsloth Studio, LocalAI and OpenAI serve, or ComfyUI's own API (comfyui.js); editing through Unsloth Studio's own API (see editImage). Used for Multi AI members with the Image generator role whose
// model draws pictures (Qwen-Image, FLUX…) and cannot take a chat request.
import fs from 'node:fs';
import path from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { resolveInside } from './workspace.js';
import { apiRoot, paced, serverModelId } from './media.js';
import { comfyImages, comfyUrl, isComfyUI, randomSeed } from './comfyui.js';

const TIMEOUT_MS = 10 * 60 * 1000;   // a first image after a model load can take minutes
export const LOG_FILE = '.model-loom/images.jsonl';   // the project's generations, newest last (ImageTool.log)

// The endpoint for an AI from Settings → AI: its Base URL with or without /v1.
export function imagesUrl(baseUrl) {
  return `${apiRoot(baseUrl)}/v1/images/generations`;
}

// The files to write: the path itself for one image, name-1.png, name-2.png… for several. The servers send
// PNG, so the extension is .png whatever the brief asked for.
function targets(file, n) {
  const stem = file.slice(0, file.length - path.extname(file).length);
  return n === 1 ? [`${stem}.png`] : Array.from({ length: n }, (_, i) => `${stem}-${i + 1}.png`);
}

// Width and height from a PNG's IHDR chunk; null for anything else.
function pngSize(bytes) {
  if (bytes.length < 24 || bytes.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

// The server's own words for a failed request, which say more than the status ("No image model loaded").
async function failure(response) {
  const body = await response.text().catch(() => '');
  let message = body;
  try {
    const parsed = JSON.parse(body);
    message = parsed.error?.message || parsed.detail?.message || parsed.detail || parsed.message || body;
  } catch {}
  return new Error(`HTTP ${response.status}${message ? `: ${String(typeof message === 'string' ? message : JSON.stringify(message)).slice(0, 500)}` : ''}`);
}

function save(target, bytes, revisedPrompt) {
  fs.mkdirSync(path.dirname(target.full), { recursive: true });
  fs.writeFileSync(target.full, bytes);
  return { path: target.relative, bytes: bytes.length, ...pngSize(bytes), revisedPrompt };
}

// Options an OpenAI-compatible server may lack, under their API names: sent only when given; a server that
// names one in a 400/422 answer gets the request again without it.
const OPTIONAL = { seed: 'seed', negative: 'negative_prompt', quality: 'quality' };

// Generates n images and saves them as PNG under cwd. Returns { saved: [{ path, bytes, width, height }] (paths
// relative to cwd), seed: the seed used or sent, unused: the given options the server or model did not take }.
// comfy: the server is ComfyUI (isComfyUI), which has its own API; there seed is random when unset.
export async function generateImages({ baseUrl, apiKey, model, prompt, negative, seed, quality, size, n = 1, file, cwd, signal, comfy = false }) {
  if (!baseUrl) throw new Error('this AI has no Base URL, so it has no images endpoint (Settings → AI)');
  const files = targets(file, n).map((target) => {
    const full = resolveInside(cwd, target);
    return { full, relative: path.relative(cwd, full).split(path.sep).join('/') };
  });
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  if (comfy) {
    const result = await comfyImages({ baseUrl, apiKey, model, prompt, negative, seed: seed ?? randomSeed(), size, n, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (quality) result.unused.push('quality');
    return { saved: result.images.slice(0, files.length).map((bytes, i) => save(files[i], bytes)), seed: result.seed, unused: result.unused };
  }
  const given = { seed, negative, quality };
  const extras = Object.fromEntries(Object.entries(OPTIONAL).filter(([key]) => given[key] !== undefined && given[key] !== '').map(([key, name]) => [name, given[key]]));
  const unused = [];
  let response;
  for (;;) {
    response = await fetch(imagesUrl(baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ prompt, n, size: size || '1024x1024', response_format: 'b64_json', ...(model ? { model } : {}), ...extras }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.ok) break;
    const error = await failure(response);
    const refused = Object.keys(extras).filter((name) => error.message.includes(name));
    if (![400, 422].includes(response.status) || !refused.length) throw error;
    for (const name of refused) {
      delete extras[name];
      unused.push(Object.keys(OPTIONAL).find((key) => OPTIONAL[key] === name));
    }
  }
  const data = (await response.json()).data || [];
  if (!data.length) throw new Error('the server returned no images');
  const saved = [];
  for (const [i, item] of data.slice(0, files.length).entries()) {
    let bytes;
    if (item.b64_json) bytes = Buffer.from(item.b64_json, 'base64');
    else if (item.url) {
      // A server that ignores response_format answers with links, relative ones on its own host.
      const url = new URL(item.url, imagesUrl(baseUrl));
      const sameHost = url.origin === new URL(imagesUrl(baseUrl)).origin;
      const image = await fetch(url, { headers: sameHost && apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: timeout });
      if (!image.ok) throw await failure(image);
      bytes = Buffer.from(await image.arrayBuffer());
    } else continue;
    saved.push(save(files[i], bytes, item.revised_prompt));
  }
  if (!saved.length) throw new Error('the server returned no image data');
  return { saved, seed: extras.seed, unused };
}

// ---------------------------------------------------------------- editing (Unsloth Studio)

// Editing has no OpenAI-compatible endpoint in Unsloth Studio: its own POST /api/inference/images/generate
// takes the source as init_image plus a workflow, and answers with gallery records whose file is fetched
// from the record's url. Same server and API key as generation.
export const EDIT_MODES = ['edit', 'inpaint', 'outpaint', 'upscale', 'reference'];
const studioRoot = apiRoot;
export const editUrl = (baseUrl) => `${studioRoot(baseUrl)}/api/inference/images/generate`;
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const dataUrl = (bytes, type = 'image/png') => `data:${type};base64,${bytes.toString('base64')}`;
const round16 = (value) => Math.max(16, Math.ceil(value / 16) * 16);      // a canvas that must hold the image
const near16 = (value) => Math.max(16, Math.round(value / 16) * 16);      // an output size close to the source's
const OVERLAP = 16;   // px of the original repainted along an outpaint seam, so the new area blends in

// Reading and writing pixels: Electron's nativeImage (PNG and JPEG, BGRA bitmaps). Tests pass their own.
async function electronCodec() {
  const { nativeImage } = await import('electron');
  return {
    read(full) {
      const image = nativeImage.createFromPath(full);
      if (image.isEmpty()) throw new Error(`cannot read ${path.basename(full)} as an image (PNG or JPEG)`);
      const { width, height } = image.getSize();
      return { width, height, bgra: image.toBitmap() };
    },
    png: (bgra, width, height) => nativeImage.createFromBitmap(bgra, { width, height }).toPNG(),
  };
}

function canvas(width, height, value) {
  const buffer = Buffer.alloc(width * height * 4, value);
  for (let i = 3; i < buffer.length; i += 4) buffer[i] = 255;
  return buffer;
}

function fill(buffer, width, { x, y, w, h }, value) {
  for (let row = y; row < y + h; row++) buffer.fill(value, (row * width + x) * 4, (row * width + x + w) * 4);
  for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) buffer[(row * width + col) * 4 + 3] = 255;
}

// A region in px, or in fractions of the image when every value is at most 1; clamped to the image.
function pixelRect(region, width, height) {
  const fractions = ['x', 'y', 'width', 'height'].every((k) => region[k] <= 1);
  const sx = fractions ? width : 1;
  const sy = fractions ? height : 1;
  const x = Math.max(0, Math.round(region.x * sx));
  const y = Math.max(0, Math.round(region.y * sy));
  const w = Math.min(width - x, Math.round(region.width * sx));
  const h = Math.min(height - y, Math.round(region.height * sy));
  if (w <= 0 || h <= 0) throw new Error('the region is outside the image');
  return { x, y, w, h };
}

// What the loaded model can do, from Studio's status: models differ (Qwen-Image-2.1 has edit and reference
// but no inpaint or upscale; it repaints an area through edit with a mask layer instead). null: not Studio.
async function studioCaps(baseUrl, auth, signal) {
  try {
    const response = await fetch(`${studioRoot(baseUrl)}/api/inference/images/status`, { headers: auth, signal });
    if (!response.ok) return null;
    const status = await response.json();
    return { family: status.family, workflows: status.workflows || [], maskEdit: (status.conditioning?.localized_edit_modes || []).includes('mask') };
  } catch {
    return null;
  }
}

// Inpaint and outpaint as an edit with a mask layer, for a model without inpaint.
const maskedEdit = (caps) => caps && !caps.workflows.includes('inpaint') && caps.workflows.includes('edit') && caps.maskEdit;

// The request body for each mode, with the masks and padded canvas it needs.
async function editBody({ mode, prompt, source, mask, region, extend, references, upscale, strength, size, cwd, codec, caps }) {
  const full = resolveInside(cwd, source);
  const image = codec.read(full);
  const init = dataUrl(fs.readFileSync(full), MIME[path.extname(full).toLowerCase()] || 'image/png');
  const [sw, sh] = size ? size.split('x').map(Number) : [];
  const out = { width: near16(sw || image.width), height: near16(sh || image.height) };
  const extra = strength ? { strength } : {};
  if (mode === 'edit') return { prompt, workflow: 'edit', init_image: init, ...out, ...extra };
  if (mode === 'upscale') return { prompt, init_image: init, upscale: upscale || 2, ...extra };
  if (mode === 'reference') {
    if (!references?.length) throw new Error('reference needs `references`: the project paths of the other images');
    const reference_images = references.map((file) => {
      const ref = resolveInside(cwd, file);
      return dataUrl(fs.readFileSync(ref), MIME[path.extname(ref).toLowerCase()] || 'image/png');
    });
    return { prompt, workflow: 'reference', init_image: init, reference_images, ...out, ...extra };
  }
  if (mode === 'inpaint') {
    let maskImage;
    if (mask) {
      const fullMask = resolveInside(cwd, mask);
      maskImage = dataUrl(fs.readFileSync(fullMask), MIME[path.extname(fullMask).toLowerCase()] || 'image/png');
    } else if (region) {
      const m = canvas(image.width, image.height, 0);
      fill(m, image.width, pixelRect(region, image.width, image.height), 255);
      maskImage = dataUrl(codec.png(m, image.width, image.height));
    } else throw new Error('inpaint needs `region` (the area to repaint) or `mask` (a white-on-black mask file)');
    if (maskedEdit(caps)) {
      return { prompt: `In the masked area of Image 1: ${prompt}. Keep everything outside the masked area unchanged.`, workflow: 'edit', init_image: init, localized_edit: { mode: 'mask', image: maskImage }, width: near16(image.width), height: near16(image.height) };
    }
    return { prompt, init_image: init, mask_image: maskImage, width: near16(image.width), height: near16(image.height), ...extra };
  }
  // outpaint: the source on a larger gray canvas, the mask white over the new area and a seam of the original.
  const side = (k) => Math.max(0, Math.round(extend?.[k] || 0));
  const [left, right, top, bottom] = ['left', 'right', 'top', 'bottom'].map(side);
  if (!left && !right && !top && !bottom) throw new Error('outpaint needs `extend` with px to add on at least one side');
  const width = round16(image.width + left + right);
  const height = round16(image.height + top + bottom);
  const padded = canvas(width, height, 127);
  for (let row = 0; row < image.height; row++) image.bgra.copy(padded, ((top + row) * width + left) * 4, row * image.width * 4, (row + 1) * image.width * 4);
  const m = canvas(width, height, 255);
  const keep = {
    x: left + (left ? OVERLAP : 0),
    y: top + (top ? OVERLAP : 0),
    w: image.width - (left ? OVERLAP : 0) - (right || width > image.width + left ? OVERLAP : 0),
    h: image.height - (top ? OVERLAP : 0) - (bottom || height > image.height + top ? OVERLAP : 0),
  };
  fill(m, width, keep, 0);
  if (maskedEdit(caps)) {
    return { prompt: `Fill the gray border areas of Image 1 (the masked area) so the picture continues seamlessly: ${prompt}. Keep the original middle part unchanged.`, workflow: 'edit', init_image: dataUrl(codec.png(padded, width, height)), localized_edit: { mode: 'mask', image: dataUrl(codec.png(m, width, height)) }, width, height };
  }
  return { prompt, workflow: 'outpaint', init_image: dataUrl(codec.png(padded, width, height)), mask_image: dataUrl(codec.png(m, width, height)), width, height, ...extra };
}

// The OpenAI images edit API (POST /v1/images/edits, multipart): the standard other servers (OpenAI,
// LocalAI…) serve. It covers edit and inpaint only; its mask marks the area to repaint as transparent.
async function openaiEdit({ baseUrl, apiKey, model, mode, prompt, source, mask, region, size, cwd, codec, signal }) {
  const full = resolveInside(cwd, source);
  const image = codec.read(full);
  const form = new FormData();
  form.append('image', new Blob([codec.png(image.bgra, image.width, image.height)], { type: 'image/png' }), 'image.png');
  if (mode === 'inpaint') {
    const alpha = canvas(image.width, image.height, 0);              // opaque: kept
    if (mask) {
      const m = codec.read(resolveInside(cwd, mask));                // white-on-black → transparent where white
      for (let i = 0; i < alpha.length; i += 4) alpha[i + 3] = 255 - (m.bgra[i] + m.bgra[i + 1] + m.bgra[i + 2]) / 3;
    } else if (region) {
      const { x, y, w, h } = pixelRect(region, image.width, image.height);
      for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) alpha[(row * image.width + col) * 4 + 3] = 0;
    } else throw new Error('inpaint needs `region` (the area to repaint) or `mask` (a white-on-black mask file)');
    form.append('mask', new Blob([codec.png(alpha, image.width, image.height)], { type: 'image/png' }), 'mask.png');
  }
  form.append('prompt', prompt);
  form.append('n', '1');
  form.append('size', size || `${image.width}x${image.height}`);
  form.append('response_format', 'b64_json');
  if (model) form.append('model', model);
  const response = await fetch(`${studioRoot(baseUrl)}/v1/images/edits`, { method: 'POST', headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, body: form, signal });
  if (response.status === 404) throw new Error('HTTP 404: this server has neither the Unsloth Studio image API nor the OpenAI /v1/images/edits endpoint');
  if (!response.ok) throw await failure(response);
  const item = ((await response.json()).data || [])[0];
  if (item?.b64_json) return Buffer.from(item.b64_json, 'base64');
  if (item?.url) {
    const answer = await fetch(new URL(item.url, `${studioRoot(baseUrl)}/`), { signal });
    if (!answer.ok) throw await failure(answer);
    return Buffer.from(await answer.arrayBuffer());
  }
  throw new Error('the server returned no image');
}

// Edits an image of the project and saves the result as PNG. Returns [{ path, bytes, width, height }].
// Unsloth Studio's own API first (every mode); a server without it gets edit and inpaint through the
// OpenAI edits API, and outpaint, upscale and reference are refused there.
export async function editImage({ baseUrl, apiKey, model, mode = 'edit', prompt, source, file, cwd, signal, codec, ...options }) {
  if (!baseUrl) throw new Error('this AI has no Base URL (Settings → AI)');
  if (!EDIT_MODES.includes(mode)) throw new Error(`unknown mode "${mode}"; one of ${EDIT_MODES.join(', ')}`);
  const target = resolveInside(cwd, file || `${source.slice(0, source.length - path.extname(source).length)}-${mode}.png`);
  const finalTarget = target.endsWith('.png') ? target : `${target.slice(0, target.length - path.extname(target).length)}.png`;
  codec ||= await electronCodec();
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const both = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const auth = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const caps = await studioCaps(baseUrl, auth, both);
  if (caps && mode === 'reference' && !caps.workflows.includes('reference')) throw new Error(`the loaded model (${caps.family}) has no reference workflow; load one that has (e.g. Qwen-Image-2.1, FLUX.2)`);
  const body = await editBody({ mode, prompt, source, cwd, codec, caps, ...options });
  const response = await fetch(editUrl(baseUrl), { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify(body), signal: both });
  let bytes;
  if (response.status === 404 || response.status === 405) {
    if (mode !== 'edit' && mode !== 'inpaint') throw new Error(`HTTP ${response.status}: ${mode} needs Unsloth Studio's image API, which this server does not have (other servers support edit and inpaint only)`);
    bytes = await openaiEdit({ baseUrl, apiKey, model, mode, prompt, source, cwd, codec, signal: both, ...options });
  } else {
    if (!response.ok) {
      const error = await failure(response);
      // "upscale is not supported for the 'qwen-image-2.1' model family": the model loaded in Studio decides.
      if (response.status === 400 && /not supported/.test(error.message)) error.message += ' Load a model in Unsloth Studio that supports it, or use another mode (edit works on most image models).';
      throw error;
    }
    const record = ((await response.json()).images || [])[0];
    if (!record?.url) throw new Error('the server returned no image');
    const image = await fetch(new URL(record.url, `${studioRoot(baseUrl)}/`), { headers: auth, signal: both });
    if (!image.ok) throw await failure(image);
    bytes = Buffer.from(await image.arrayBuffer());
  }
  fs.mkdirSync(path.dirname(finalTarget), { recursive: true });
  fs.writeFileSync(finalTarget, bytes);
  return [{ path: path.relative(cwd, finalTarget).split(path.sep).join('/'), bytes: bytes.length, ...pngSize(bytes) }];
}

// Model names of the image models the servers above serve; an AI whose model matches is used for images
// without asking its server.
const IMAGE_MODEL = /image|flux|sdxl|stable-?diffusion|dall-e|hidream|kolors|playground-v|sana|lumina/i;

// Asks the server which task its model does (Unsloth Studio lists "task": "text-to-image").
async function servesImages(source) {
  try {
    const base = source.baseUrl.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
    const response = await fetch(`${base}/v1/models`, {
      headers: source.apiKey ? { Authorization: `Bearer ${source.apiKey}` } : {},
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return false;
    const models = (await response.json()).data || [];
    const own = models.filter((m) => !source.model || m.id === source.model);
    return own.some((m) => /image/i.test(m.task || ''));
  } catch {
    return false;
  }
}

// The generate_image and edit_image tools of a chat. sources() → the AIs with a Base URL ({ id, name, baseUrl, apiKey, model });
// preferred: ids of the AIs to use first (a Multi AI team's Image generator members).
export class ImageTool {
  // onRequest(source id, ok): each request this tool sent to an image server, when it ends.
  constructor({ cwd, sources, preferred = [], progress, codec, onRequest }) {
    this.cwd = cwd;
    this.onRequest = onRequest || (() => {});
    this.codec = codec;                // pixels for masks and outpaint (Electron's nativeImage when unset)
    this.sources = sources;
    this.preferred = preferred;
    this.progress = progress || (() => {});
    this.running = new Set();
    this.generations = new Map();      // identical calls in one user request share one server operation
    this.found = null;                 // the AI picked by looking at the servers, kept for the chat
  }

  // An AI known to draw: a team's Image generator member, a model named like an image model, or the one
  // whose server said so.
  isImageSource(source) {
    return this.preferred.includes(source.id) || IMAGE_MODEL.test(source.model || '') || source.id === this.found?.id;
  }

  imageNames() {
    return this.sources().filter((s) => this.isImageSource(s)).map((s) => s.name);
  }

  // A named AI is used only if it draws: models fill `ai` with their own chat model's name, whose server
  // has no image model ("No image model loaded"). Otherwise the chat's image AI is used.
  async pick(name) {
    const sources = this.sources();
    let named = null;
    if (name) {
      const wanted = name.trim().toLowerCase();
      named = sources.find((s) => s.name.toLowerCase() === wanted) || sources.find((s) => s.model?.toLowerCase() === wanted) || null;
      if (named && this.isImageSource(named)) return named;
    }
    try {
      return await this.defaultSource(sources);
    } catch (error) {
      if (named) return named;                         // nothing else draws: let its server answer
      throw error;
    }
  }

  async defaultSource(sources) {
    const preferred = this.preferred.map((id) => sources.find((s) => s.id === id)).find(Boolean);
    if (preferred) return preferred;
    if (this.found && sources.some((s) => s.id === this.found.id)) return this.found;
    this.found = sources.find((s) => IMAGE_MODEL.test(s.model || ''));
    for (const source of this.found ? [] : sources) {
      if (await servesImages(source) || await isComfyUI(source)) {
        this.found = source;
        break;
      }
    }
    if (!this.found) throw new Error('No image model found among the AIs in Settings → AI. Add the image server (e.g. Unsloth Studio with Qwen-Image, or ComfyUI) as an AI with its Base URL, key and model.');
    return this.found;
  }

  beginTurn() {
    this.generations.clear();
  }

  async generate({ ai, prompt, path: file, size = '1024x1024', n = 1, seed, negative, quality }) {
    const source = await this.pick(ai);
    const files = targets(file, n).map((target) => resolveInside(this.cwd, target));
    const key = JSON.stringify([source.id, source.baseUrl, source.model, prompt.trim(), files, size, n, seed, negative?.trim(), quality]);
    const existing = this.generations.get(key);
    if (existing) {
      const completed = await existing;
      const unchanged = completed.stamps.every(({ full, size, mtimeMs }) => {
        try { const stat = fs.statSync(full); return stat.isFile() && stat.size === size && stat.mtimeMs === mtimeMs; } catch { return false; }
      });
      if (unchanged) return { ...completed.result, reused: true };
    }
    const operation = this.generateOnce(source, { prompt, file, size, n, seed, negative, quality }).then((result) => ({
      result,
      stamps: result.saved.map((saved) => {
        const full = resolveInside(this.cwd, saved.path);
        const { size, mtimeMs } = fs.statSync(full);
        return { full, size, mtimeMs };
      }),
    }));
    this.generations.set(key, operation);
    try {
      return (await operation).result;
    } catch (error) {
      // Failures and cancellations can be retried; never memoize an error as a successful image.
      if (this.generations.get(key) === operation) this.generations.delete(key);
      throw error;
    }
  }

  async generateOnce(source, { prompt, file, size, n, seed, negative, quality }) {
    const controller = new AbortController();
    this.running.add(controller);
    try {
      await paced(source, controller.signal, this.progress);
      this.progress(source.name, `generating ${n > 1 ? `${n} images` : 'an image'}${size ? ` ${size}` : ''}…`);
      const comfy = await isComfyUI(source);
      try {
        const model = comfy ? source.model : await serverModelId(source);
        const result = await generateImages({ ...source, model, prompt, negative, seed, quality, size, n, file, cwd: this.cwd, signal: controller.signal, comfy });
        this.onRequest(source.id, true);
        const logged = this.log({ source, prompt, negative, quality, size, ...result });
        return { source, comfy, ...result, ...(logged ? {} : { logFailed: true }) };
      } catch (error) {
        if (error.name !== 'AbortError') this.onRequest(source.id, false);
        // Which server answered: the fix is on that machine (load the model there, or pick another AI).
        if (/^(HTTP \d|fetch failed|the server)/.test(error.message)) error.message = `${comfy ? `${source.name} (ComfyUI ${comfyUrl(source.baseUrl)})` : `${source.name} (${imagesUrl(source.baseUrl)})`}: ${error.message}`;
        throw error;
      }
    } finally {
      this.running.delete(controller);
      this.progress(source.name, '');
    }
  }

  // One JSON line per generation in the project's LOG_FILE, so a chat can see what was drawn before and not
  // repeat it. Returns false when the line could not be written (the images are saved all the same).
  log({ source, prompt, negative, quality, size, saved, seed, unused }) {
    const entry = { time: new Date().toISOString(), ai: source.name, model: source.model || undefined, prompt, negative: negative || undefined,
      quality: quality || undefined, seed, size, files: saved.map((f) => f.path), unused: unused.length ? unused : undefined };
    try {
      const full = resolveInside(this.cwd, LOG_FILE);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.appendFileSync(full, `${JSON.stringify(entry)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  async edit({ ai, mode = 'edit', image, path: file, ...options }) {
    const source = await this.pick(ai);
    const controller = new AbortController();
    this.running.add(controller);
    try {
      await paced(source, controller.signal, this.progress);
      this.progress(source.name, `${mode === 'edit' ? 'editing' : `${mode}:`} ${path.basename(image)}…`);
      if (await isComfyUI(source)) throw new Error(`${source.name} is a ComfyUI server: edit_image does not work with ComfyUI yet, only generate_image does`);
      try {
        const saved = await editImage({ ...source, model: await serverModelId(source), mode, source: image, file, cwd: this.cwd, codec: this.codec, signal: controller.signal, ...options });
        this.onRequest(source.id, true);
        return { source, saved };
      } catch (error) {
        if (error.name !== 'AbortError') this.onRequest(source.id, false);
        if (/^(HTTP \d|fetch failed|the server)/.test(error.message)) error.message = `${source.name} (${editUrl(source.baseUrl)}): ${error.message}`;
        throw error;
      }
    } finally {
      this.running.delete(controller);
      this.progress(source.name, '');
    }
  }

  abort() {
    for (const controller of this.running) controller.abort();
  }

  // only: the tool names to expose (generate_image, edit_image); all when unset.
  mcpServer({ only } = {}) {
    const names = this.imageNames();
    return createSdkMcpServer({
      name: 'images',
      version: '1.0.0',
      alwaysLoad: true,
      instructions: 'Generates raster images (PNG) with an image model from Settings → AI and edits images of the project with it, saving the results in the project folder. Use the returned paths exactly when referencing the images. Generate one image by default. Reuse successful results; repeating an identical call within the same user request returns the existing files without generating again.',
      tools: [
        tool('generate_image',
          'Generate PNG image(s) from a text prompt with an image model and save them in the project. Default: one image, including logos; variants only when the user requests them. Returns the saved file paths (relative to the project folder) and their sizes. A success completes generation: reuse the saved path for integration. Identical calls in the same user request reuse the existing result. Write a complete visual prompt: subject, composition, style, lighting, colors; no references to this chat.',
          {
            prompt: z.string().describe('The full visual description of the image'),
            path: z.string().describe('Where to save it, relative to the project folder, e.g. assets/img/hero.png (saved as .png; with n > 1 as hero-1.png, hero-2.png…)'),
            size: z.string().optional().describe('WIDTHxHEIGHT in px, each a multiple of 16 (e.g. 1024x1024, 1344x768); default 1024x1024'),
            n: z.number().int().min(1).max(3).optional().describe('Number of images, 1-3 (default 1); use more than one only when the user asks for variants'),
            ai: z.string().optional().describe(`Usually omit: the chat's image model is used. Only to choose between image models${names.length > 1 ? ` (${names.join(', ')})` : ''}; never the name of a chat model`),
            negative: z.string().optional().describe('What must not appear, for models with a negative prompt (ComfyUI checkpoint models such as SDXL, servers that take negative_prompt). FLUX and Qwen-Image ignore it: also describe the wanted alternative in the prompt'),
            seed: z.number().int().min(0).max(2 ** 48).optional().describe('Usually omit: a new random seed is used. Pass a seed from an earlier result, with the same prompt and size, only to repeat or slightly vary that image'),
            quality: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional().describe('Detail level for GPT-Image servers (OpenAI): high for heroes, covers, small text; omit for the server default'),
          },
          async (args) => {
            try {
              const { source, saved, reused, comfy, seed, unused = [], logFailed } = await this.generate({ ...args, n: args.n || 1 });
              const lines = saved.map((f) => `- ${f.path} (${f.width && f.height ? `${f.width}x${f.height}, ` : ''}${Math.round(f.bytes / 1024)} KB)`);
              const notes = [
                ...(seed === undefined ? [] : [`Seed: ${seed}${comfy ? '' : ' (sent to the server)'}`]),
                ...(unused.length ? [`Not supported by this server or model, so not used: ${unused.join(', ')}`] : []),
                ...(logFailed ? [`The generation log ${LOG_FILE} could not be written`] : []),
              ];
              return { content: [{ type: 'text', text: [reused ? `Already generated by ${source.name} for this user request. No new image was generated; reuse these existing files:` : `Generated by ${source.name}${source.model ? ` (${source.model})` : ''} and saved:`, ...lines, ...notes, '', 'Image generation is complete. Continue the next step using these paths; if a code member owns integration, call mcp__multi__delegate with the existing path. Reference these files relative to the file that uses them (e.g. from index.html in the project root: src="assets/img/hero.png").'].join('\n') }] };
            } catch (error) {
              const message = error.name === 'AbortError' ? 'stopped' : error.name === 'TimeoutError' ? 'the server did not answer in 10 minutes' : error.message;
              return { content: [{ type: 'text', text: `Image generation failed: ${message}` }], isError: true };
            }
          }),
        tool('edit_image',
          [
            'Change an existing image of the project with the image model and save the result as a new PNG (the source stays). Modes:',
            '- edit (default): prompt is an instruction ("make it night, keep the fox the same").',
            '- inpaint: repaint only `region` (or the white area of `mask`); prompt says what goes there.',
            '- outpaint: extend the canvas by `extend` px per side; prompt describes the whole scene.',
            '- upscale: enlarge `upscale` times (default 2) with redrawn detail; prompt is a short description of the image.',
            '- reference: a new image from `image` plus `references` (Image 1 = image, Image 2… = references, in order); prompt describes the new image.',
            'Every mode works with Unsloth Studio; other servers support only edit and inpaint; ComfyUI none.',
          ].join('\n'),
          {
            image: z.string().describe('The image to change, a path in the project (e.g. assets/img/cat.png)'),
            prompt: z.string().describe('Instruction (edit) or description (other modes), see the modes above'),
            mode: z.enum(EDIT_MODES).optional().describe('edit (default), inpaint, outpaint, upscale or reference'),
            path: z.string().optional().describe('Where to save the result in the project; default <image name>-<mode>.png next to the source'),
            region: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).optional()
              .describe('inpaint: the area to repaint, in px of the source or as fractions 0–1 of its width and height'),
            mask: z.string().optional().describe('inpaint: a mask image in the project instead of region (white = repaint, black = keep)'),
            extend: z.object({ left: z.number().optional(), right: z.number().optional(), top: z.number().optional(), bottom: z.number().optional() }).optional()
              .describe('outpaint: px to add on each side'),
            references: z.array(z.string()).max(9).optional().describe('reference: paths of the other images in the project'),
            upscale: z.number().min(1).max(4).optional().describe('upscale: the factor, 1–4 (default 2)'),
            strength: z.number().gt(0).max(1).optional().describe('inpaint/upscale: how much to redraw, low keeps close to the source (server default when omitted)'),
            size: z.string().optional().describe('edit/reference: output WIDTHxHEIGHT (default: the source size)'),
            ai: z.string().optional().describe(`Usually omit: the chat's image model is used${names.length > 1 ? ` (${names.join(', ')})` : ''}; never the name of a chat model`),
          },
          async (args) => {
            try {
              const { source, saved } = await this.edit(args);
              const lines = saved.map((f) => `- ${f.path} (${f.width && f.height ? `${f.width}x${f.height}, ` : ''}${Math.round(f.bytes / 1024)} KB)`);
              return { content: [{ type: 'text', text: [`${args.mode || 'edit'} of ${args.image} by ${source.name}${source.model ? ` (${source.model})` : ''}, saved:`, ...lines, '', 'The source file is unchanged. Use the new path where the edited image should appear.'].join('\n') }] };
            } catch (error) {
              const message = error.name === 'AbortError' ? 'stopped' : error.name === 'TimeoutError' ? 'the server did not answer in 10 minutes' : error.message;
              return { content: [{ type: 'text', text: `Image editing failed: ${message}` }], isError: true };
            }
          }),
      ].filter((definition) => !only || only.includes(definition.name)),
    });
  }
}
