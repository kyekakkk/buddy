import { partnerById, type PartnerId } from './partners';

export type ExportableMessage = { role: 'user' | 'buddy'; text: string; partner?: PartnerId };

export function conversationMarkdown(messages: readonly ExportableMessage[]): string {
  return messages.map((message) => {
    const who = message.role === 'user' ? 'Вы' : partnerById(message.partner).name;
    return `${who}: ${message.text}\n`;
  }).join('\n');
}
