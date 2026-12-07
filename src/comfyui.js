// generate_image on a ComfyUI server. ComfyUI has no OpenAI images endpoint (POST /v1/images/generations
// answers 405): a text-to-image workflow is built from the models and nodes the server has (GET /object_info),
// queued with POST /prompt, waited for in GET /history/<id>, and its images are downloaded from GET /view.
import { apiRoot } from './media.js';

const auth = (apiKey) => (apiKey ? { Authorization: `Bearer ${apiKey}` } : {});
const comfyRoots = new Map();   // server root → Promise<true>, kept once a server said it is ComfyUI
const POLL_MS = 1000;
const SAVE_NODE = 'save';

export const comfyUrl = (baseUrl) => `${apiRoot(baseUrl)}/prompt`;
export const randomSeed = () => Math.floor(Math.random() * 2 ** 48);

// A ComfyUI server tells its version in GET /system_stats. A failed check is asked again next time (the server
// may be starting); a positive one is kept.
export function isComfyUI(source) {
  if (!source?.baseUrl) return Promise.resolve(false);
  const root = apiRoot(source.baseUrl);
  if (comfyRoots.has(root)) return comfyRoots.get(root);
  const check = fetch(`${root}/system_stats`, { headers: auth(source.apiKey), signal: AbortSignal.timeout(4000) })
    .then(async (response) => response.ok && Boolean((await response.json()).system?.comfyui_version))
    .catch(() => false);
  comfyRoots.set(root, check);
  check.then((yes) => { if (!yes) comfyRoots.delete(root); });
  return check;
}

// The values a node input accepts: [[a, b], {…}] in older servers, ["COMBO", { options: [a, b] }] in newer ones.
const choices = (spec) => (Array.isArray(spec?.[0]) ? spec[0] : spec?.[1]?.options || []);
const stem = (name) => String(name).split(/[\\/]/).pop().replace(/\.(safetensors|ckpt|pt|pth|gguf|bin)$/i, '').toLowerCase();

const NODES = ['CheckpointLoaderSimple', 'UNETLoader', 'CLIPLoader', 'VAELoader', 'EmptyFlux2LatentImage', 'Flux2Scheduler', 'FluxGuidance', 'APG'];

async function nodeInfo(root, headers, signal) {
  const entries = await Promise.all(NODES.map(async (name) => {
    const response = await fetch(`${root}/object_info/${name}`, { headers, signal });
    if (!response.ok) return [name, null];
    const info = (await response.json())[name];
    return [name, info ? { ...info.input?.optional, ...info.input?.required } : null];
  }));
  return Object.fromEntries(entries);
}

// Distilled models draw in a few steps; their full-size versions need more.
const FAST = /turbo|lightning|lcm|hyper|schnell|klein|distill/i;
const isFast = (name) => FAST.test(name) && !/base/i.test(name);

// The model of the AI (Settings → AI → model), matched by file name with or without folder and extension;
// with none set, the server's first checkpoint, else its first FLUX.2/FLUX.3 diffusion model.
export function pickModel(model, checkpoints, unets) {
  const wanted = model ? stem(model) : '';
  const find = (list) => (model ? list.find((name) => name === model) || list.find((name) => stem(name) === wanted) : null);
  const checkpoint = find(checkpoints);
  if (checkpoint) return { kind: 'checkpoint', name: checkpoint };
  const unet = find(unets);
  if (unet) return { kind: 'unet', name: unet };
  if (model) return null;
  if (checkpoints.length) return { kind: 'checkpoint', name: checkpoints[0] };
  const flux = unets.find((name) => fluxFamily(name));
  return flux ? { kind: 'unet', name: flux } : null;
}

// The text encoder type of a FLUX diffusion model (CLIPLoader's "type"), null for other models.
function fluxFamily(name) {
  if (/flux[-_. ]?3/i.test(name)) return 'flux3';
  if (/flux[-_. ]?2|klein/i.test(name)) return 'flux2';
  return null;
}

// APG (Sadat et al., ICLR 2025) in place of plain CFG for checkpoint models: drops the part of the guidance
// that oversaturates and caps its size. The paper's SDXL values: eta 0, norm threshold 15, momentum -0.5.
const APG = { eta: 0, norm_threshold: 15, momentum: -0.5 };

// The API-format workflow for one prompt. Throws when the server lacks what the model needs.
// negative: what must not appear; only checkpoint models (real CFG) use it.
export function buildWorkflow(info, { model, prompt, negative = '', width, height, n, seed }) {
  const checkpoints = choices(info.CheckpointLoaderSimple?.ckpt_name);
  const unets = choices(info.UNETLoader?.unet_name);
  const picked = pickModel(model, checkpoints, unets);
  if (!picked) {
    const has = [...checkpoints, ...unets];
    throw new Error(model
      ? `the server has no model "${model}" (it has: ${has.join(', ') || 'none'}). Set the model of this AI in Settings → AI to one of them.`
      : `the server has no checkpoint or FLUX.2/FLUX.3 model (it has: ${has.join(', ') || 'none'})`);
  }
  const save = { class_type: 'SaveImage', inputs: { images: ['decode', 0], filename_prefix: 'ModelLoom' } };
  if (picked.kind === 'checkpoint') {
    const fast = isFast(picked.name);
    const apg = !fast && info.APG;
    return {
      model: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: picked.name } },
      ...(apg ? { apg: { class_type: 'APG', inputs: { model: ['model', 0], ...APG } } } : {}),
      positive: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['model', 1] } },
      negative: { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['model', 1] } },
      latent: { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: n } },
      sampler: { class_type: 'KSampler', inputs: { model: [apg ? 'apg' : 'model', 0], positive: ['positive', 0], negative: ['negative', 0], latent_image: ['latent', 0], seed, steps: fast ? 6 : 25, cfg: fast ? 1.5 : 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1 } },
      decode: { class_type: 'VAEDecode', inputs: { samples: ['sampler', 0], vae: ['model', 2] } },
      [SAVE_NODE]: save,
    };
  }
  const family = fluxFamily(picked.name);
  if (!family) throw new Error(`generate_image builds ComfyUI workflows for checkpoint models and FLUX.2/FLUX.3 diffusion models; "${picked.name}" is neither`);
  const missing = ['CLIPLoader', 'VAELoader', 'EmptyFlux2LatentImage', 'Flux2Scheduler'].filter((node) => !info[node]);
  if (missing.length) throw new Error(`the server lacks the nodes ${missing.join(', ')} that ${picked.name} needs; update ComfyUI`);
  if (!choices(info.CLIPLoader.type).includes(family)) throw new Error(`this ComfyUI does not know the "${family}" text encoder of ${picked.name}; update ComfyUI`);
  const encoders = choices(info.CLIPLoader.clip_name);
  const encoder = encoders.find((name) => (family === 'flux3' || /klein/i.test(picked.name) ? /qwen/i : /mistral/i).test(name)) || encoders[0];
  // taesd, taef1… are preview decoders; pixel_space is no VAE file.
  const vaes = choices(info.VAELoader.vae_name).filter((name) => !/^(taes|taef|pixel_space)/i.test(name));
  const vae = vaes.find((name) => /flux[-_. ]?2/i.test(name)) || vaes[0];
  if (!encoder) throw new Error(`the server has no text encoder for ${picked.name} (models/text_encoders)`);
  if (!vae) throw new Error(`the server has no VAE for ${picked.name} (models/vae)`);
  const fast = isFast(picked.name);
  const guided = !fast && info.FluxGuidance;
  return {
    model: { class_type: 'UNETLoader', inputs: { unet_name: picked.name, weight_dtype: 'default' } },
    clip: { class_type: 'CLIPLoader', inputs: { clip_name: encoder, type: family } },
    vae: { class_type: 'VAELoader', inputs: { vae_name: vae } },
    text: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['clip', 0] } },
    ...(guided ? { guidance: { class_type: 'FluxGuidance', inputs: { conditioning: ['text', 0], guidance: 4 } } } : {}),
    latent: { class_type: 'EmptyFlux2LatentImage', inputs: { width, height, batch_size: n } },
    sigmas: { class_type: 'Flux2Scheduler', inputs: { steps: fast ? 4 : 20, width, height } },
    guider: { class_type: 'BasicGuider', inputs: { model: ['model', 0], conditioning: [guided ? 'guidance' : 'text', 0] } },
    pick: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
    noise: { class_type: 'RandomNoise', inputs: { noise_seed: seed } },
    sampler: { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['noise', 0], guider: ['guider', 0], sampler: ['pick', 0], sigmas: ['sigmas', 0], latent_image: ['latent', 0] } },
    decode: { class_type: 'VAEDecode', inputs: { samples: ['sampler', 0], vae: ['vae', 0] } },
    [SAVE_NODE]: save,
  };
}

// The server's words for a rejected workflow: POST /prompt answers 400 with error and node_errors.
async function promptFailure(response) {
  const body = await response.text().catch(() => '');
  let message = body;
  try {
    const parsed = JSON.parse(body);
    const nodes = Object.values(parsed.node_errors || {}).flatMap((node) => (node.errors || []).map((e) => `${node.class_type}: ${e.details || e.message}`));
    message = [parsed.error?.message || parsed.error, ...nodes].filter(Boolean).join('; ');
  } catch {}
  return new Error(`HTTP ${response.status}${message ? `: ${String(message).slice(0, 500)}` : ''}`);
}

function executionError(status) {
  const failed = (status?.messages || []).find(([kind]) => kind === 'execution_error')?.[1];
  if (failed) return new Error(`the server failed in ${failed.node_type}: ${String(failed.exception_message || '').trim().slice(0, 500)}`);
  if ((status?.messages || []).some(([kind]) => kind === 'execution_interrupted')) return new Error('the server interrupted the generation');
  return new Error('the server failed the generation');
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

// A stopped call should not leave its job queued or running on the server.
async function cancel(root, headers, id) {
  const signal = AbortSignal.timeout(4000);
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  try {
    await post(`${root}/queue`, { delete: [id] });
    const queue = await (await fetch(`${root}/queue`, { headers, signal })).json();
    if ((queue.queue_running || []).some((item) => item?.[1] === id)) await post(`${root}/interrupt`, { prompt_id: id });
  } catch {}
}

// Generates n images for the prompt. Returns { images: their bytes (PNG), seed: the one used, unused: the
// options this model does not take (negative for FLUX, which has no CFG) }. seed: random when unset.
export async function comfyImages({ baseUrl, apiKey, model, prompt, negative, size, n = 1, seed = randomSeed(), signal }) {
  const root = apiRoot(baseUrl);
  const headers = auth(apiKey);
  const [width, height] = (size || '1024x1024').split('x').map((v) => Math.max(16, Math.round(Number(v) / 16) * 16 || 1024));
  const workflow = buildWorkflow(await nodeInfo(root, headers, signal), { model, prompt, negative, width, height, n, seed });
  const unused = negative && !workflow.negative ? ['negative'] : [];
  const queued = await fetch(`${root}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ prompt: workflow, client_id: 'model-loom' }),
    signal,
  });
  if (!queued.ok) throw await promptFailure(queued);
  const id = (await queued.json()).prompt_id;
  if (!id) throw new Error('the server did not queue the workflow');
  let entry;
  try {
    while (!entry) {
      await sleep(POLL_MS, signal);
      const response = await fetch(`${root}/history/${encodeURIComponent(id)}`, { headers, signal });
      if (!response.ok) throw await promptFailure(response);
      const found = (await response.json())[id];
      if (found && (found.status?.completed !== false || found.status?.status_str === 'error')) entry = found;
    }
  } catch (error) {
    if (signal?.aborted) await cancel(root, headers, id);
    throw error;
  }
  if (entry.status?.status_str === 'error') throw executionError(entry.status);
  const files = entry.outputs?.[SAVE_NODE]?.images || [];
  if (!files.length) throw new Error('the server returned no images');
  const images = [];
  for (const file of files.slice(0, n)) {
    const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder || '', type: file.type || 'output' });
    const response = await fetch(`${root}/view?${query}`, { headers, signal });
    if (!response.ok) throw await promptFailure(response);
    images.push(Buffer.from(await response.arrayBuffer()));
  }
  return { images, seed, unused };
}
