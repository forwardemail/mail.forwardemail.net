/**
 * The parts of the Vercel AI SDK (Apache-2.0) the assistant uses, in one
 * module so they load only when a request is made: someone who never turns
 * the assistant on never downloads them.
 */
import '../../polyfills';

export {
  extractReasoningMiddleware,
  jsonSchema,
  streamText,
  tool,
  wrapLanguageModel,
  type ModelMessage,
} from 'ai';
export { createOpenAICompatible } from '@ai-sdk/openai-compatible';
