// GPT-6.3 Astra through Codex: its standard window is 272k (Codex shows 95%, 258k); Codex lets a chat ask for up to
// 872k (shown 828k). Past 272k input tokens the API bills the whole request at the long-context rate, about twice
// the input price. The Codex model list offers the long variant as its own model, and the AI keeps the window it was added with.
export const LONG_CONTEXT = { model: 'gpt-6.3-astra', value: 'gpt-6.3-astra@828k', window: 872000, priceAbove: 272000 };
// The point where the chat warns that the price is about to double: 85% of priceAbove (about 231k tokens).
export const LONG_CONTEXT_WARN = Math.round(LONG_CONTEXT.priceAbove * 0.85);
