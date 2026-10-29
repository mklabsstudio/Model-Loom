import { activeChain, compressFile, readChat } from './compress.js';
import { historyTokens } from './transcript.js';

// All automatic/switch size decisions use the same compressor as the manual action.
// The caller supplies a disposable fork: failures must never alter the original chat.
export async function fitChat(file, { targetWindow, force = false, ...options }) {
  if (!(targetWindow > 0)) throw new Error('The target context window is unknown. Set Context, tokens in AI settings.');
  const chain = activeChain(readChat(file));
  if (!chain.length) throw new Error('The chat has no messages to transfer.');
  if (!force && historyTokens(chain) <= targetWindow * 0.65) return { compressed: false };
  const result = await compressFile(file, { ...options, targetWindow, compressorWindow: targetWindow });
  if (historyTokens(activeChain(readChat(file))) > targetWindow * 0.65) {
    throw new Error('The compressed history still exceeds the safe context budget. The original chat is unchanged.');
  }
  return { compressed: true, ...result };
}
