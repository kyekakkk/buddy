export type ReplyVoice = {
  speak(text: string, onend: () => void): void;
  cancel(): void;
};

type VoiceWindow = Window & { __buddyVoice?: ReplyVoice };

export function activeVoice(): ReplyVoice {
  const injected = (window as VoiceWindow).__buddyVoice;
  if (injected) return injected;
  return {
    speak(text, onend) {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'en-US';
      utterance.onend = () => onend();
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(utterance);
    },
    cancel() {
      window.speechSynthesis?.cancel();
    },
  };
}
