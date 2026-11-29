import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

const PAGE_SIZE = 12;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const blocks = (entry) => Array.isArray(entry.message?.content) ? entry.message.content : [];

export function indexHistoryImages(chain) {
  const images = [];
  const calls = new Map();
  let topic = '';
  function add(block, id, label) {
    const source = block?.source;
    if (block?.type !== 'image' || source?.type !== 'base64' || !IMAGE_TYPES.has(source.media_type) || !source.data) return;
    images.push({ id, label, topic, mimeType: source.media_type, data: source.data });
  }
  for (const entry of chain) {
    const content = blocks(entry);
    if (entry.type === 'user' && !entry.isMeta && !content.some((block) => block.type === 'tool_result')) {
      const text = typeof entry.message?.content === 'string' ? entry.message.content
        : content.filter((block) => block.type === 'text').map((block) => block.text).join(' ');
      if (text?.trim()) topic = text.replace(/\s+/g, ' ').trim().slice(0, 140);
    }
    for (const [index, block] of content.entries()) {
      if (block.type === 'tool_use') calls.set(block.id, block.name);
      if (entry.type !== 'user') continue;
      if (entry.uuid) add(block, `${entry.uuid}:${index}`, 'User attachment');
      if (block.type !== 'tool_result' || !block.tool_use_id || !Array.isArray(block.content)) continue;
      for (const [partIndex, part] of block.content.entries()) {
        add(part, `${block.tool_use_id}:${partIndex}`, calls.get(block.tool_use_id) || 'Tool result');
      }
    }
  }
  return images;
}

export function historyImageResult(images, { image_id, page = 1, query = '' } = {}) {
  if (image_id) {
    const image = images.find(({ id }) => id === image_id);
    if (!image) return { isError: true, content: [{ type: 'text', text: 'Image ID not found in this chat. List images to find an ID.' }] };
    return { content: [{ type: 'image', mimeType: image.mimeType, data: image.data }] };
  }
  const terms = query.toLowerCase().trim().split(/\s+/u).filter(Boolean);
  const matches = images.filter(({ label, topic }) => terms.every((term) => `${label} ${topic}`.toLowerCase().includes(term)));
  const offset = (page - 1) * PAGE_SIZE;
  const rows = matches.reverse().slice(offset, offset + PAGE_SIZE)
    .map(({ id, label, topic }) => `${id} | ${label}${topic ? ` | ${topic}` : ''}`);
  const text = rows.length
    ? [`Historical images, page ${page} of ${Math.ceil(matches.length / PAGE_SIZE)}. Pass an image_id to open just that image.`, ...rows].join('\n')
    : 'No historical images on this page.';
  return { content: [{ type: 'text', text }] };
}

export function historyImageServer(readChain, enabled) {
  return createSdkMcpServer({ name: 'history', version: '1.0.0', tools: [
    tool('open_image', 'List older images from the original history of this chat, or open exactly one by image_id. Use when an archived screenshot or attachment is needed to answer the current request.', {
      image_id: z.string().max(200).optional(),
      query: z.string().max(140).optional().describe('Filter by words from the original request or tool name when listing.'),
      page: z.number().int().min(1).max(10000).optional(),
    }, async (input) => {
      if (!enabled()) return { isError: true, content: [{ type: 'text', text: 'Historical image viewing is disabled in General settings.' }] };
      try {
        return historyImageResult(indexHistoryImages(readChain()), input);
      } catch {
        return { isError: true, content: [{ type: 'text', text: 'The original chat history is unavailable.' }] };
      }
    }),
  ] });
}
