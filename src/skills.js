// Model Loom's own skills, kept as a local Claude Code plugin in the app's data folder so they reach
// every session without touching ~/.claude. A disabled skill moves to skills-disabled/: the plugin
// loads only skills/, and nothing is deleted.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, shell } from 'electron';

const PLUGIN_NAME = 'agent-desk';

export const pluginDir = () => path.join(app.getPath('userData'), 'plugin');
const enabledDir = () => path.join(pluginDir(), 'skills');
const disabledDir = () => path.join(pluginDir(), 'skills-disabled');

// Skills Model Loom ships with. Each is written once; after that it is the user's like any other skill, so
// a removed one is not brought back and an edited one is not overwritten. .builtin-skills keeps a hash of
// the text written for each: a file that still has it was not edited and takes a newer version.
const BUILTIN = {
  'image-generation': `---
name: image-generation
description: Generate raster images (PNG) with the image model from Settings → AI through the generate_image tool, edit existing ones with edit_image (edit, inpaint, outpaint, upscale, reference), save them in the project and reference them by their real relative paths. Use when the user asks to generate, draw, create or change an image, picture, photo, illustration, logo, icon or background, or images for a page or document.
---

# Image Generation

Images come from the \`mcp__images__generate_image\` tool: it sends the prompt to the image model's server
(OpenAI images API \`/v1/images/generations\`, or ComfyUI's own API), saves the PNG in the project folder and returns its path.
If the tool is deferred, load it with ToolSearch first. If there is no such tool, tell the user to add the
image server (for example Unsloth Studio with Qwen-Image, or ComfyUI) in Settings → AI with its Base URL, API key and model.

## Steps

1. One call per image. If the project has \`.model-loom/images.jsonl\` (the tool logs every generation there:
   prompt, seed, files, newest last), read its last 30 lines first - see "Not repeating".
2. Write the prompt in English as in "Writing the prompt".
3. \`path\`: a file in the project. Use the project's existing images folder if it has one, otherwise
   \`assets/img/<short-kebab-name>.png\`. Never a path outside the project.
4. \`size\`: width x height in px, multiples of 16, by purpose: square or avatar 1024x1024, hero or banner
   1344x768 (or 1536x640), portrait 768x1344, icon 512x512. Omit for 1024x1024.
5. Independent images can be generated in parallel (several calls in one message).
6. A successful result means the image is saved. Reuse its returned path and continue the next step;
   never generate it again because a code write, delegation or tool discovery failed. If a code member
   owns HTML/CSS integration, delegate it with the existing path. Then check it as in "Checking the result".

## Writing the prompt

- Sentences, not a keyword list, in this order: subject and action, place, composition and camera, light,
  palette, medium. Concrete materials and things ("navy tweed coat", "worn brass") instead of general words.
- Choose every axis yourself instead of leaving the model's default: composition (shot size, angle, lens,
  where the subject sits - off-centre unless symmetry is the point), light (overcast, harsh noon, fluorescent,
  screen glow, candle, low winter sun…), palette (2-4 named colours; hex for brand colours), medium (photo on a
  named film or camera, gouache, risograph, linocut, ink wash, clay 3D, isometric vector, paper collage…),
  era and place, texture, mood.
- Defaults that make a picture look generated - use one only when it is chosen for a reason: golden-hour
  backlight, a dead-centre symmetric subject, background blur with no reason, teal-orange or purple-neon
  grading, poreless skin and generic pretty faces, the same fine detail everywhere, and quality words
  ("8k", "masterpiece", "ultra detailed", "cinematic"). Photos of people: an age, distinct features, real skin
  texture, everyday detail, no retouching.
- What must not appear: describe the wanted alternative ("an empty street", "a plain wall behind").
  \`negative\` works only on models with a negative prompt (ComfyUI checkpoint models such as SDXL); FLUX and
  Qwen-Image ignore it, and the result says when it was not used.
- Words in the image: the exact text in quotes, where it goes and its lettering, and "no other text".
- By model: GPT-Image - labelled parts Scene / Subject / Details / Constraints, \`quality: "high"\` for heroes,
  covers and small text; Qwen-Image - a long, detailed description; FLUX - subject first, style last.

## Not repeating

Both the image model and you drift to the most typical picture, and on FLUX, Qwen-Image and turbo models a new
seed alone changes little. Variety comes from the prompt:
1. Think of 4-5 different readings of the request (another idea, composition or medium) and how typical each
   is. Unless the user described the look, use a less typical one that still serves the purpose.
2. Compare with the log: use a medium, palette, light and composition that its recent prompts do not have. A
   set made for one place (icons, the illustrations of one page) keeps one style on purpose - vary only the
   subject and composition there.
3. With a shell, choose between equally good options by a real random draw
   (\`node -e "console.log(Math.floor(Math.random() * 5))"\`): a choice you make "at random" repeats.
4. \`seed\`: omit it, a new random one is used and returned. Pass a returned seed only to redo that image
   with a small change of the prompt.

## Checking the result

Open the saved image and check: everything the prompt requires is there; written words are spelled right;
hands, faces and object shapes are whole; no artefacts or watermark; none of the defaults above slipped in; it
does not repeat an earlier image of the project. On a failure, fix it once with \`edit_image\` (or one new
generation with a changed prompt), then report what is still wrong instead of generating again.

## Variants and the user's choice

Generate one image by default, including logos, heroes, covers and avatars. Make variants only when the
user asks for options or variants. Do not create extra images to confirm a successful generation.

Every round is exactly 3 variants - the first one and every Regenerate after it; never 2, never 4.

1. Three calls with \`n: 1\`, each with its own prompt - three readings from "Not repeating" that differ in at
   least three of composition, light, palette and medium - saved as \`name-1.png\`, \`name-2.png\`, \`name-3.png\`;
   the user sees them in the chat. With several image models (the \`ai\` choices), a different model per
   variant adds variety too. Only for small differences of one picture: one call with \`n: 3\` and \`path\`
   \`name.png\` (the files come back as \`name-1.png\` … \`name-3.png\`). A later round gets its own name so the
   earlier files stay: \`name-b\`, then \`name-c\` (\`name-b-1.png\` … \`name-b-3.png\`).
2. Ask with AskUserQuestion, one question, header "Variant", exactly these four options:
   - "Variant 1", "Variant 2", "Variant 3": description = its path and one line on how it differs;
   - "Regenerate": "Make 3 new variants; say in the comment what to change".
   The user can add a comment to the pick; it comes after " — Comment: " in the answer.
3. Variant picked: copy that file to the final path (\`name.png\`) and use only that path from then on. A
   comment with the pick ("brighter", "no background") is an edit of that variant: \`edit_image\` with the
   comment as the instruction and \`path: name.png\`. Leave the other variant files; delete them only if the user asks.
4. Regenerate: a new round of exactly 3, under the round's own name, with the comment worked into the prompt
   (without a comment, change composition and style noticeably). After three rounds with no pick, stop generating and ask what is wrong
   with the images, in plain text, before spending another round.
5. If AskUserQuestion is not available, list the variants with their paths and ask in the answer which one to use.

## Editing an existing image

When the user wants to change an image that exists (one generated earlier in the chat or a file in the
project), edit it with \`mcp__images__edit_image\` instead of generating a new one: the rest of the picture
stays as it is. The source file is kept; the result is a new file (default \`<name>-<mode>.png\`, or \`path\`).

| The user asks | mode | What to pass |
|---|---|---|
| change something ("make it night", "ginger cat", "remove the text") | edit | prompt = the instruction; say what must stay the same |
| change one area ("replace the sky", "add a hat") | inpaint | region = that area (px or fractions 0–1, e.g. top half: x 0, y 0, width 1, height 0.5), prompt = what goes there |
| more space around it, another aspect ratio | outpaint | extend = px per side (e.g. 1024x1024 → 1344x1024: left 160, right 160); prompt = the whole scene |
| bigger, sharper | upscale | upscale = 2 (up to 4; the result's side must stay within the model's limit, about 2700 px) |
| combine images, put this object into that scene | reference | references = the other images; prompt refers to them as Image 1 (image), Image 2… |

- Use the edited file's path from then on (in code, replace the old path where the edited image should appear).
- edit and inpaint work on any image server; outpaint, upscale and reference need Unsloth Studio, and what
  works also depends on the model loaded there (Qwen-Image-2.1: edit, inpaint, outpaint, reference, no upscale).
  When a mode is refused, say so with the server's reason and offer edit or a new generation.
- Never claim an image cannot be edited before trying \`edit_image\`.

## Paths in the answer

- Use exactly the paths the tool returned; never invent a file name, a URL, or a path to an image that was
  not generated, and never link the image server's URLs.
- In code, write the path relative to the file that uses it: from \`index.html\` in the project root
  \`src="assets/img/hero.png"\`; from \`css/style.css\` \`url("../assets/img/hero.png")\`.
- In a chat answer, show each image as \`![alt text](assets/img/hero.png)\` followed by its path, size and a
  one-line alt text.

## When it fails

Report the tool's error as it is (the server's own message, e.g. "No image model loaded") and what the user
can do. Do not replace the image with a placeholder service URL; offer an SVG drawing only if the user wants it.
`,
  'video-generation': `---
name: video-generation
description: Generate video clips (MP4) with the video model from Settings → AI through the generate_video tool, save them in the project and use them by their real relative paths. Use when the user asks to generate, create or animate a video, clip, intro, background video or an image into a video.
---

# Video Generation

Videos come from \`mcp__media__generate_video\`: it sends the prompt to the video model's server (OpenAI videos
API, \`/v1/videos\`, as Unsloth Studio serves it), waits for the job and saves the MP4 in the project. If the tool
is deferred, load it with ToolSearch first. If there is no video model, tell the user to add the server (for
example Unsloth Studio with MiniMax-H3, LTX-2 or Wan 2.2) in Settings → AI with its Base URL, key and model.

## Before the call

- Ask at most ONE question, and only when something essential is missing (what the clip shows). Put
  everything else you need into that one question, or choose sensible defaults yourself: style from the
  request, 5 seconds, \`assets/video/<short-kebab-name>.mp4\`. A clear request gets no question at all.
  AskUserQuestion needs 2–4 real options; without them, ask in your answer in plain text.
- Always tell the user before the call that the video takes several minutes: about 10 minutes for a 5 s clip at
  the default size, about 25 minutes in HD (times for MiniMax-H3 on one GPU; longer clips take longer).

## Steps

1. One call per clip; make one, show it, and only then the next unless the user asked for several.
2. Prompt, in English, written as a short timeline (details in "Writing the prompt"). One shot per clip
   unless the user asked for cuts.
3. \`path\`: \`assets/video/<short-kebab-name>.mp4\` or the project's video folder. \`seconds\`: 5 by default,
   3–10 (the model rounds it).
4. \`size\`: omit it for the fast default 960x544. Pass \`1344x768\` only when the user asks for HD, high quality
   or a large video (about 2.5 times slower); \`544x960\` for vertical (stories, reels).
5. Image to video: \`first_frame\` = an image of the project (generate it first with generate_image if needed).
6. In a page: \`<video src="assets/video/intro.mp4" autoplay muted loop playsinline></video>\` for a background,
   \`controls\` for content. In the answer, \`![intro](assets/video/intro.mp4)\` shows a player.

## Writing the prompt

A clip is a few seconds: every instruction competes for that time. Write it in this order:
1. The opening frame: subject (specific - age, clothing, material), place, light, style or film look.
2. What happens, in order, with present-tense verbs - one or two actions for 5 s. For 8 s or more, time it:
   "[0-3 s] … [3-6 s] …". Animate only what can move; name speed ("slowly", "suddenly").
3. Camera as movement + range + speed: "static locked-off", "slow push-in from medium to close-up",
   "handheld follow at walking pace", "orbit 90° left". One camera move per shot.
4. Sound, when the model makes audio, as its own layer: ambience, effects tied to actions ("a door slam as it
   closes"), music (instrument, tempo, when it enters), speech as \`The man says: "…"\` with short lines.
5. What to keep out, in the prompt or in \`negative\` (models that take it): "no on-screen text, subtitles or
   watermarks; no morphing, flicker or extra limbs". Never ask the video model for text you need to read -
   add titles in the page or editor instead.

Image to video: describe only the motion and the camera; the image already gives the look. Do not describe a
different scene from the image - the clip fights it.

Variety and repeats: the same prompt with a new \`seed\` is a variation; for really different clips change the
shot (scale, camera move, time of day, light). Keep the \`seed\` of a clip the user liked and change one thing at
a time (camera, then light, then sound), so they can see what each change did.

## Checking the result

The tool saves the file; it does not check it. If a frame tool or ffmpeg is available, look at a frame from the
start, middle and end (\`ffmpeg -ss 2 -i clip.mp4 -frames:v 1 f.png\`) and Read them: wrong subject, morphing,
garbled text or a frozen clip is a failed take: say what is wrong, and since each take costs minutes, make
another one with the fixed prompt only when the user asked for a finished result without stops; else offer it.
`,
  'audio': `---
name: audio
description: Speech, voices and audio with the models in Settings → AI through the media tools - text to speech (generate_speech), voice cloning (create_voice, list_voices), speech recognition and subtitles (transcribe_audio), music, sound effects and audio editing (audio_workflow). Use when the user asks to voice, narrate or read text aloud, clone or save a voice, transcribe a recording or make subtitles, or create music, a song, a sound effect, or change, convert or split a recording.
---

# Audio

The \`mcp__media__*\` tools send the work to the AI that does it (a Multi AI member with the role, else an AI
whose model or server says so) and save the results in the project. Load deferred tools with ToolSearch first.

| The user asks | Tool | Notes |
|---|---|---|
| voice-over, read this aloud | generate_speech | text exactly as it should be said; path .mp3 (web) or .wav; voice = a saved voice id or a speaker of the model |
| use / clone my voice | create_voice, then generate_speech | sample: a clean 5–30 s recording of one speaker in the project (the server transcribes it; never pass the text to speak as recording_says); then generate_speech with voice = the returned id |
| which voices are there | list_voices | |
| the user attaches a recording to clone (again) | create_voice with it, every time | a voice id from earlier in the chat may be deleted; never reuse one for a new recording |
| what does this recording say, subtitles | transcribe_audio | save_to .txt, or .srt for subtitles; language if known |
| music, a song, a jingle | audio_workflow music | mode song with lyrics and a style in instructions, or instrumental; duration_s |
| a sound effect | audio_workflow music | mode sfx, instructions = the sound |
| change a song (extend, repaint a part, restyle, cover) | audio_workflow music | source + edit {action, ranges, strength, extend_s} |
| change what a recording says / how it is said | audio_workflow edit | edit.mode words + markup, or delivery + speed / pitch_steps / instructions |
| say this in that voice (without saving it) | audio_workflow clone | reference = recording or voice id, text |
| this recording in another voice, or sung | audio_workflow convert | source, reference, convert {mode speech or singing} |
| split vocals and music | audio_workflow separate | source; each stem is saved as its own file |

- Save under \`assets/audio/<short-kebab-name>.<ext>\` or the project's audio folder. The source of an edit is
  kept; use the new file's path from then on.
- Clone only voices the user gave you or said they may use. When the recording is missing, say so in your answer
  and stop: the user attaches it with +, by dragging it in or with ⌘V. AskUserQuestion is only for a choice between
  2–4 real options, never for asking for a file.
- Voices, cloning, music and editing need Unsloth Studio with an audio model loaded (e.g. Kokoro or VibeVoice for
  speech, ACE-Step for music, Whisper for recognition). When the server refuses, say so with its reason.
- In the answer, \`![greeting](assets/audio/greeting.mp3)\` shows a player.

## Speech text

Write the \`text\` for the ear, exactly as it should sound:
- Numbers, dates, money, units, abbreviations and symbols in words, in the text's language ("2026" → "twenty
  twenty-six", "5 km" → "five kilometres", "%" → "percent"); a rare acronym letter by letter ("E-T-A").
- No markdown, emoji, bullets, links or code: they are read aloud or break the voice. Lists become sentences.
- Punctuation is the pacing: a period is a pause, a comma a short one, "…" a hesitation; a blank line is a longer
  pause (paragraph). Short sentences for urgency, longer for calm.
- Tone goes in \`instructions\` ("warm, unhurried, smiling"), not into the text; keep it consistent with the words.
- Long text: about 500 words per call at most; split at paragraph ends into \`name-1\`, \`name-2\` … with the
  same voice, and keep the \`seed\` the same when the model takes one so the parts sound alike.
- Names and terms the model may misread: write them as they sound (e.g. "nginx" → "engine-x").

## Music prompt

For \`audio_workflow\` music (ACE-Step and similar):
- \`instructions\` = the caption: genre and era, mood, the lead instruments, vocal type (e.g. "breathy female
  alto"), texture words (warm, crisp, airy, punchy), production ("lo-fi tape", "big room"). Specific beats vague:
  never just "a sad song". Keep the styles compatible; for a change, describe it as a sequence ("sparse piano
  intro, then full band").
- Tempo, key and metre go in \`options\` ({bpm: 96, keyscale: "A minor", timesignature: "4/4"}), not in the
  caption, and must match it (no "slow ballad" at bpm 160). Stable: bpm 60–180, common keys, 4/4, 3/4, 6/8.
- \`lyrics\` with section tags on their own lines: [Intro], [Verse], [Pre-Chorus], [Chorus], [Bridge], [Outro];
  one short modifier at most ("[Chorus - anthemic]"). 6-10 syllables per line, similar counts in matching lines,
  one central image per song, no stacked adjectives. Instrumental: \`instrumental: true\` or [Instrumental].
- \`duration_s\`: 30–60 s for a jingle or loop, 120–240 s for a song; longer songs repeat or lose structure.
- Sound effect (mode sfx): the source, the action and the space ("heavy wooden door slams in a stone hall,
  short echo"), 1–5 s.
- Variants differ in arrangement, tempo or mood, not only in seed. Keep the \`seed\` of a take the user liked
  when changing one thing about it.

## Variants and the user's choice

Make variants only when the user asks for options or variants (a voice, a jingle, a theme to pick from). Every
round is exactly 3 variants - the first one and every Regenerate after it; never 2, never 4.

1. Three calls, one per variant, each different in what the user would choose by (voice, tempo, style, mood),
   saved as \`name-1.<ext>\`, \`name-2.<ext>\`, \`name-3.<ext>\`. A later round gets its own name so the earlier
   files stay: \`name-b-1\` … \`name-b-3\`, then \`name-c-…\`.
2. Show each with a player (\`![Variant 1](assets/audio/name-1.mp3)\` …), then ask with AskUserQuestion, one question,
   header "Variant", exactly four options: "Variant 1", "Variant 2", "Variant 3" (description = its path and one line
   on how it differs) and "Regenerate" ("Make 3 new variants; say in the comment what to change").
3. Variant picked: copy it to the final path (\`name.<ext>\`) and use only that path from then on; a comment with
   the pick is an edit of that variant.
4. Regenerate: a new round of exactly 3 with the comment worked in. After three rounds with no pick, stop and ask
   what is wrong, in plain text, before another round.
`,
};

const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');

// Skills shipped as folders, one per Multi AI role that has no tool of its own (src/builtin-skills/<id>/: SKILL.md
// with its references and scripts): written like BUILTIN, with every file of the folder.
const BUILTIN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'builtin-skills');
function folderFiles(dir, prefix = '') {
  let entries;
  try { entries = fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }); } catch { return {}; }
  return Object.assign({}, ...entries.map((entry) => {
    const rel = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) return folderFiles(dir, rel);
    return entry.name === '.DS_Store' ? {} : { [rel]: fs.readFileSync(path.join(dir, rel), 'utf8') };
  }));
}
// id → { relative path → text }: the inline skills above, then the folders.
function builtinSkills() {
  const skills = Object.fromEntries(Object.entries(BUILTIN).map(([id, text]) => [id, { 'SKILL.md': text }]));
  for (const entry of fs.existsSync(BUILTIN_DIR) ? fs.readdirSync(BUILTIN_DIR, { withFileTypes: true }) : []) {
    if (entry.isDirectory()) skills[entry.name] = folderFiles(path.join(BUILTIN_DIR, entry.name));
  }
  return skills;
}
// A skill's hash: its SKILL.md alone (as before folders), or every file with its path.
const filesHash = (files) => (Object.keys(files).length === 1 && files['SKILL.md'] !== undefined ? hash(files['SKILL.md'])
  : hash(Object.keys(files).sort().map((rel) => `${rel}\0${files[rel]}`).join('\0')));

function writeBuiltins() {
  const record = path.join(pluginDir(), '.builtin-skills');
  let written = {};
  try { written = JSON.parse(fs.readFileSync(record, 'utf8')); } catch {}
  if (Array.isArray(written)) written = Object.fromEntries(written.map((id) => [id, null]));   // first format: ids only
  let changed = false;
  for (const [id, files] of Object.entries(builtinSkills())) {
    if (!files['SKILL.md'] || written[id] === filesHash(files)) continue;
    const folder = [enabledDir(), disabledDir()].map((dir) => path.join(dir, id)).find((f) => fs.existsSync(path.join(f, 'SKILL.md')));
    const current = folder && Object.fromEntries(Object.keys(files).map((rel) => {
      try { return [rel, fs.readFileSync(path.join(folder, rel), 'utf8')]; } catch { return [rel, '']; }
    }));
    // New: written. Unedited since Model Loom wrote it: the newer version replaces it. Edited, or the user's own
    // skill of the same name: left alone.
    if (!(id in written) && !folder) {
      for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(enabledDir(), id, rel)), { recursive: true });
        fs.writeFileSync(path.join(enabledDir(), id, rel), text);
      }
    } else if (folder && written[id] && filesHash(current) === written[id]) {
      for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(folder, rel)), { recursive: true });
        fs.writeFileSync(path.join(folder, rel), text);
      }
    } else continue;
    written[id] = filesHash(files);
    changed = true;
  }
  if (changed) fs.writeFileSync(record, JSON.stringify(written));
}

export function ensurePlugin() {
  const manifest = path.join(pluginDir(), '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(manifest)) {
    fs.mkdirSync(path.dirname(manifest), { recursive: true });
    fs.writeFileSync(manifest, JSON.stringify({ name: PLUGIN_NAME, version: '1.0.0', description: 'Skills managed in Model Loom' }, null, 2));
  }
  fs.mkdirSync(enabledDir(), { recursive: true });
  fs.mkdirSync(disabledDir(), { recursive: true });
  writeBuiltins();
  return pluginDir();
}

// The name the Skill tool knows a skill of this plugin by.
export const skillToolName = (id) => `${PLUGIN_NAME}:${id}`;

function frontmatter(text) {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] || '';
  const field = (key) => new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(block)?.[1].trim().replace(/^(['"])(.*)\1$/, '$2') || '';
  return { name: field('name'), description: field('description') };
}

function readFolder(dir, enabled) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, 'SKILL.md')))
    .map((entry) => {
      const meta = frontmatter(fs.readFileSync(path.join(dir, entry.name, 'SKILL.md'), 'utf8'));
      return { id: entry.name, name: meta.name || entry.name, description: meta.description, enabled, path: path.join(dir, entry.name), tool: skillToolName(entry.name) };
    });
}

// Preferred skills remain visible in each session; their full bodies load through Skill only when relevant.
// `claude`: Claude Code's enabled skills (claude-skills.js), when the session loads them.
export function alwaysSkillsPrompt(always = [], claude = []) {
  const skills = [...readFolder(enabledDir(), true), ...claude.filter((skill) => skill.enabled)].filter((skill) => always.includes(skill.id));
  if (!skills.length) return '';
  return ['# Preferred skills', 'Consider these skills for each task. Their instructions are not loaded. When relevant, load the skill with Skill before following it; skills do not change your team role.',
    ...skills.map(skill => `- ${skill.tool}: ${(skill.description || '').slice(0, 180)}`)].join('\n');
}

export function listSkills() {
  ensurePlugin();
  return [...readFolder(enabledDir(), true), ...readFolder(disabledDir(), false)]
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Skill folder names come from the window: only plain names, never a path.
function folderOf(id) {
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id.startsWith('.')) throw new Error(`Invalid skill name: ${id}`);
  for (const dir of [enabledDir(), disabledDir()]) {
    if (fs.existsSync(path.join(dir, id, 'SKILL.md'))) return path.join(dir, id);
  }
  throw new Error(`No skill named ${id}`);
}

export function setSkillEnabled(id, enabled) {
  const from = folderOf(id);
  const to = path.join(enabled ? enabledDir() : disabledDir(), id);
  if (from !== to) fs.renameSync(from, to);
  return listSkills();
}

export function readSkill(id) {
  return fs.readFileSync(path.join(folderOf(id), 'SKILL.md'), 'utf8');
}

export function saveSkill(id, text) {
  if (!frontmatter(text).description) throw new Error('SKILL.md needs a front matter block with name and description.');
  fs.writeFileSync(path.join(folderOf(id), 'SKILL.md'), text);
  return listSkills();
}

export function createSkill(id) {
  ensurePlugin();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error('Use lowercase letters, digits and dashes for the name.');
  const dir = path.join(enabledDir(), id);
  if (fs.existsSync(dir) || fs.existsSync(path.join(disabledDir(), id))) throw new Error(`A skill named ${id} already exists.`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: What this skill does and when to use it (the model reads this to decide).\n---\n\n# ${id}\n\nSteps the agent should follow.\n`);
  return listSkills();
}

// To the Trash, so a removed skill can still be restored from there.
export async function removeSkill(id) {
  await shell.trashItem(folderOf(id));
  return listSkills();
}

// Copies Cline's global skills (~/.cline/skills) and the current folder's .cline/skills into the
// plugin. Skills that already exist here are left as they are.
export function importFromCline(projectFolder) {
  ensurePlugin();
  const sources = [path.join(os.homedir(), '.cline', 'skills')];
  if (projectFolder) sources.push(path.join(projectFolder, '.cline', 'skills'), path.join(projectFolder, '.clinerules', 'skills'));
  const imported = [];
  const skipped = [];
  for (const source of sources) {
    if (!fs.existsSync(source)) continue;
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      const from = path.join(source, entry.name);
      if (!fs.statSync(from).isDirectory() || !fs.existsSync(path.join(from, 'SKILL.md'))) continue;
      const exists = fs.existsSync(path.join(enabledDir(), entry.name)) || fs.existsSync(path.join(disabledDir(), entry.name));
      if (exists) {
        skipped.push(entry.name);
        continue;
      }
      fs.cpSync(from, path.join(enabledDir(), entry.name), { recursive: true, dereference: true });
      imported.push(entry.name);
    }
  }
  return { imported, skipped, skills: listSkills() };
}

export const openSkillsFolder = () => shell.openPath(enabledDir());
