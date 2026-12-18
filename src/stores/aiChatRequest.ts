/**
 * A question for the AI Assistant's chat from elsewhere in the app (the
 * reader's summary, Catch me up). The chat panel opens, asks it and clears
 * this. Holds nothing once it has been taken.
 */
import { writable } from 'svelte/store';

export interface AiChatRequest {
  question: string;
}

export const aiChatRequest = writable<AiChatRequest | null>(null);
