'use strict';

function estimateTextTokens(text) {
  if (!text) return 0;
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  if (!s.length) return 0;
  const sym = s.match(/[{}[\]();,.:=<>+\-*/\\|`~!@#$%^&]/g);
  const ratio = (sym ? sym.length : 0) / s.length;
  const cpt = ratio > 0.08 ? 3.1 : 3.9;
  const lineBreaks = (s.match(/\n/g) || []).length;
  return Math.ceil(s.length / cpt) + Math.ceil(lineBreaks * 0.15);
}

function estimateImageTokens(detail = 'auto') {
  if (detail === 'low') return 85;
  if (detail === 'high') return 765;
  return 425;
}

function estimateMessageTokens(msg) {
  if (!msg) return 0;
  let total = 4;
  if (typeof msg.content === 'string') {
    total += estimateTextTokens(msg.content);
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part.type === 'text' && part.text) total += estimateTextTokens(part.text);
      else if (part.type === 'image_url' || part.type === 'image') total += estimateImageTokens(part.image_url?.detail);
    }
  }
  if (msg.reasoning_content) total += estimateTextTokens(msg.reasoning_content);
  if (msg.tool_calls && Array.isArray(msg.tool_calls)) total += estimateTextTokens(JSON.stringify(msg.tool_calls));
  return total;
}

function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  return messages.reduce((acc, m) => acc + estimateMessageTokens(m), 3);
}

function smartTruncate(text, maxChars = 10000) {
  if (!text) return '';
  const str = String(text);
  if (str.length <= maxChars) return str;
  const headSize = Math.floor(maxChars * 0.62);
  const tailSize = Math.floor(maxChars * 0.32);
  const omitted = str.length - headSize - tailSize;
  return `${str.slice(0, headSize)}\n\n... [truncated ${omitted.toLocaleString()} chars (~${Math.ceil(omitted / 3.8)} tokens) to save context & prevent timeout] ...\n\n${str.slice(-tailSize)}`;
}

const DEFAULT_PRICING_PER_1M = {
  'gpt-4o': { input: 2.5, output: 10 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4.1': { input: 2.0, output: 8.0 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'o3': { input: 2.0, output: 8.0 },
  'o4-mini': { input: 1.1, output: 4.4 },
  'claude-3-5-sonnet': { input: 3.0, output: 15.0 },
  'claude-sonnet-4': { input: 3.0, output: 15.0 },
  'claude-opus-4': { input: 15.0, output: 75.0 },
  'claude-3-5-haiku': { input: 0.8, output: 4.0 },
  'gemini-2.5-pro': { input: 1.25, output: 10.0 },
  'gemini-2.5-flash': { input: 0.15, output: 0.6 },
  'deepseek': { input: 0.27, output: 1.1 },
  'llama': { input: 0.2, output: 0.2 },
  'qwen': { input: 0.2, output: 0.4 },
};

function estimateCostUsd(model, promptTokens = 0, completionTokens = 0, cachedTokens = 0, customPricing = null) {
  let pricing = null;
  if (customPricing && (customPricing.input > 0 || customPricing.output > 0)) {
    pricing = customPricing;
  } else {
    const m = String(model || '').toLowerCase();
    for (const [k, v] of Object.entries(DEFAULT_PRICING_PER_1M)) {
      if (m.includes(k)) { pricing = v; break; }
    }
  }
  if (!pricing) return 0;
  const uncached = Math.max(0, promptTokens - cachedTokens);
  return Number(((uncached / 1e6) * pricing.input + (cachedTokens / 1e6) * (pricing.input * 0.25) + (completionTokens / 1e6) * pricing.output).toFixed(6));
}

module.exports = {
  estimateTextTokens,
  estimateImageTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
  smartTruncate,
  estimateCostUsd,
};
