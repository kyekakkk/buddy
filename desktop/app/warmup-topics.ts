export const warmupTopics = [
  'What did you do this morning?',
  'What is your favorite way to spend a weekend?',
  'Which place would you like to visit, and why?',
  'What kind of food do you enjoy cooking or eating?',
  'Tell me about a hobby you have practiced lately.',
  'Who is someone you like talking to, and what do you talk about?',
] as const;

export function nextWarmupTopic(current: string | null): string {
  const index = current == null ? -1 : warmupTopics.indexOf(current as (typeof warmupTopics)[number]);
  return warmupTopics[(index + 1) % warmupTopics.length];
}
