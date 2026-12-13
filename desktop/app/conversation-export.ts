export type ExportableMessage = { role: 'user' | 'buddy'; text: string };

export function conversationMarkdown(messages: readonly ExportableMessage[]): string {
  return messages.map((message) => `${message.role === 'user' ? 'Вы' : 'Buddy'}: ${message.text}\n`).join('\n');
}
