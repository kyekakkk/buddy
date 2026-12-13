'use client';

import { useEffect, useRef, useState } from 'react';

import { conversationMarkdown } from './conversation-export';
import { levelFromTimeDomain } from './mic-level';
import { partnerById, partners, type PartnerId } from './partners';
import { activeVoice } from './speak-reply';
import { nextWarmupTopic } from './warmup-topics';

declare global {
  interface Window {
    buddyDesktop?: {
      copyText: (text: string) => Promise<void>;
      exportConversation: (markdown: string) => Promise<boolean>;
    };
  }
}

type Message = { role: 'user' | 'buddy'; text: string; partner?: PartnerId };
type MicInput = { deviceId: string; label: string };
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean; shownTranscript?: string; partner: PartnerId };

const maxHistoryMessages = 100;

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [warmup, setWarmup] = useState<string | null>(null);
  const [micLevel, setMicLevel] = useState(0);
  const [meterLive, setMeterLive] = useState(false);
  const [mics, setMics] = useState<MicInput[]>([]);
  const [micId, setMicId] = useState('');
  const [speech, setSpeech] = useState<'simple' | 'rich'>('simple');
  const speechRef = useRef(speech);
  speechRef.current = speech;
  const [partner, setPartner] = useState<PartnerId>('buddy');
  const [spokenKey, setSpokenKey] = useState<string | null>(null);
  const partnerRef = useRef(partner);
  partnerRef.current = partner;
  const [status, setStatus] = useState<Status>('ready');
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState('Перед первой отправкой запись и текст диалога будут переданы в Groq для обработки.');
  const [failedTurn, setFailedTurn] = useState<FailedTurn | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelled = useRef(false);
  const meterLiveRef = useRef(false);
  const meterFrame = useRef<number | null>(null);
  const meterContext = useRef<AudioContext | null>(null);
  const shownLevel = useRef(0);
  const draftGen = useRef(0);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearDraftTimer = () => {
    if (draftTimer.current != null) clearTimeout(draftTimer.current);
    draftTimer.current = null;
  };

  const stopMeter = () => {
    meterLiveRef.current = false;
    if (meterFrame.current != null) cancelAnimationFrame(meterFrame.current);
    meterFrame.current = null;
    const context = meterContext.current;
    meterContext.current = null;
    if (context && context.state !== 'closed') void context.close();
    shownLevel.current = 0;
    setMicLevel(0);
    setMeterLive(false);
  };

  const startMeter = (stream: MediaStream) => {
    const context = new AudioContext();
    meterContext.current = context;
    if (context.state === 'suspended') void context.resume();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    context.createMediaStreamSource(stream).connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    meterLiveRef.current = true;
    setMeterLive(true);
    const tick = () => {
      if (!meterLiveRef.current) return;
      analyser.getByteTimeDomainData(samples);
      const level = levelFromTimeDomain(samples);
      if (level !== shownLevel.current) {
        shownLevel.current = level;
        setMicLevel(level);
      }
      meterFrame.current = requestAnimationFrame(tick);
    };
    meterFrame.current = requestAnimationFrame(tick);
  };

  const stopRecording = () => {
    if (recorder.current?.state === 'recording') recorder.current.stop();
  };

  const cancelRecording = (message: string) => {
    sessionToken.current += 1;
    draftGen.current += 1;
    clearDraftTimer();
    pendingStart.current = null;
    cancelled.current = true;
    setDraft('');
    const activeRecorder = recorder.current;
    if (activeRecorder?.state === 'recording') activeRecorder.stop();
    activeRecorder?.stream.getTracks().forEach((track) => track.stop());
    recorder.current = null;
    stopMeter();
    setStatus('ready');
    setNotice(message);
  };

  const sendTurn = async (audio: Blob, history: Message[] = messages, shownTranscript?: string, replyPartner: PartnerId = partnerRef.current) => {
    draftGen.current += 1;
    clearDraftTimer();
    if (!audio.size) {
      setDraft('');
      setStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('history', JSON.stringify(history));
    form.append('level', speechRef.current);
    form.append('partner', replyPartner);
    setStatus('waiting');
    try {
      const response = await fetch('/v1/turns', { method: 'POST', body: form });
      if (!response.ok) {
        const retryableStatus = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        let transcript = '';
        try {
          const body = await response.json() as { transcript?: string };
          transcript = body.transcript?.trim() ?? '';
        } catch { /* the failure body is not a transcript */ }
        if (retryableStatus && transcript && !shownTranscript) {
          setMessages((current) => [...current, { role: 'user', text: transcript }]);
          shownTranscript = transcript;
        }
        setDraft('');
        setFailedTurn({ audio, history: [...history], retryable: retryableStatus, shownTranscript, partner: replyPartner });
        setStatus('ready');
        setNotice(retryableStatus ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.');
        return;
      }
      const result = await response.json() as { transcript: string; reply: string };
      setMessages((current) => shownTranscript
        ? [...current, { role: 'buddy', text: result.reply, partner: replyPartner }]
        : [...current, { role: 'user', text: result.transcript }, { role: 'buddy', text: result.reply, partner: replyPartner }]);
      setDraft('');
      setFailedTurn(null);
      setStatus('ready');
      setNotice('Реплика обработана.');
    } catch {
      setDraft('');
      setFailedTurn({ audio, history: [...history], retryable: true, shownTranscript, partner: replyPartner });
      setStatus('ready');
      setNotice('Не удалось отправить запись. Повторите отправку или запишите новую реплику.');
    }
  };

  const exportConversation = async () => {
    try {
      const bridge = window.buddyDesktop;
      if (!bridge) throw new Error('Desktop export is unavailable');
      const saved = await bridge.exportConversation(conversationMarkdown(messages));
      if (saved) setNotice('Разговор сохранён.');
    } catch {
      setNotice('Не удалось сохранить файл. Попробуйте ещё раз.');
    }
  };

  const stopVoice = () => {
    activeVoice().cancel();
    setSpokenKey(null);
  };

  const toggleVoice = (key: string, text: string) => {
    const voice = activeVoice();
    if (spokenKey === key) {
      voice.cancel();
      setSpokenKey(null);
      return;
    }
    try {
      voice.cancel();
      setSpokenKey(key);
      voice.speak(text, () => setSpokenKey((current) => (current === key ? null : current)));
    } catch {
      voice.cancel();
      setSpokenKey(null);
      setNotice('Не удалось озвучить реплику.');
    }
  };

  const startNewConversation = () => {
    stopVoice();
    setMessages([]);
    setFailedTurn(null);
    setNotice('Новый разговор начат.');
  };

  const pollDraft = (gen: number) => {
    const post = async () => {
      if (draftGen.current !== gen || recorder.current?.state !== 'recording') return;
      const active = recorder.current;
      try { active.requestData(); } catch { /* the recorder is already stopping */ }
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (draftGen.current !== gen || recorder.current?.state !== 'recording') return;
      const blob = new Blob(chunks.current, { type: active.mimeType || 'audio/webm' });
      if (blob.size) {
        const form = new FormData();
        form.append('audio', blob, 'turn.webm');
        form.append('history', '[]');
        try {
          const response = await fetch('/v1/drafts', { method: 'POST', body: form });
          if (draftGen.current !== gen || recorder.current?.state !== 'recording') return;
          if (response.ok) {
            const result = await response.json() as { transcript?: string };
            const text = result.transcript?.trim() ?? '';
            if (text) setDraft(text);
          }
        } catch { /* a pause or a dropped partial keeps the current draft */ }
      }
      if (draftGen.current === gen && recorder.current?.state === 'recording') {
        draftTimer.current = setTimeout(post, 500);
      }
    };
    draftTimer.current = setTimeout(post, 200);
  };

  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    stopVoice();
    const token = ++sessionToken.current;
    cancelled.current = false;
    pendingStart.current = { token, fromSpace };
    try {
      const audio = micId ? { deviceId: { exact: micId } } : true;
      const stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null;
      clearDraftTimer();
      setDraft('');
      const mediaRecorder = new MediaRecorder(stream);
      chunks.current = [];
      mediaRecorder.ondataavailable = (event) => { if (event.data.size) chunks.current.push(event.data); };
      mediaRecorder.onerror = () => {
        draftGen.current += 1;
        clearDraftTimer();
        setDraft('');
        stopMeter();
        stream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        setStatus('ready');
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        stopMeter();
        stream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        if (cancelled.current) return;
        const audio = new Blob(chunks.current, { type: mediaRecorder.mimeType || 'audio/webm' });
        void sendTurn(audio);
      };
      recorder.current = mediaRecorder;
      mediaRecorder.start();
      pollDraft(draftGen.current);
      try { startMeter(stream); } catch { stopMeter(); }
      void refreshMics();
      setStatus('recording');
      setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
    } catch {
      pendingStart.current = null;
      setStatus('ready');
      setNotice('Не удалось включить микрофон. Разрешите Buddy доступ: Системные настройки macOS → Конфиденциальность и безопасность → Микрофон.');
    }
  };

  const refreshMics = async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const listed = await navigator.mediaDevices.enumerateDevices();
    const inputs = listed.filter((device) => device.kind === 'audioinput');
    setMics(inputs.map((device, index) => ({ deviceId: device.deviceId, label: device.label || `Микрофон ${index + 1}` })));
    setMicId((current) => (current && inputs.some((device) => device.deviceId === current) ? current : inputs[0]?.deviceId || ''));
  };

  useEffect(() => {
    void refreshMics().catch(() => undefined);
    const onChange = () => { void refreshMics().catch(() => undefined); };
    const devices = navigator.mediaDevices;
    if (!devices || typeof devices.addEventListener !== 'function') return;
    devices.addEventListener('devicechange', onChange);
    return () => devices.removeEventListener('devicechange', onChange);
  }, []);

  useEffect(() => {
    void fetch('/healthz').then((response) => {
      if (!response.ok) throw new Error('health check failed');
    }).catch(() => setNotice('Сервер Buddy недоступен. Запустите Go-сервис и откройте Buddy снова.'));
  }, []);

  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || spaceHeld.current || (event.target as HTMLElement)?.matches('button, input, textarea, select')) return;
      event.preventDefault(); spaceHeld.current = true; void startRecording(true);
    };
    const up = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || !spaceHeld.current) return;
      event.preventDefault();
      spaceHeld.current = false;
      if (pendingStart.current?.fromSpace) {
        pendingStart.current = null;
        sessionToken.current += 1;
        return;
      }
      stopRecording();
    };
    const blur = () => {
      if (spaceHeld.current || pendingStart.current || recorder.current) {
        spaceHeld.current = false;
        cancelRecording('Запись отменена: окно Buddy больше не активно.');
      }
    };
    window.addEventListener('keydown', down); window.addEventListener('keyup', up); window.addEventListener('blur', blur);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', blur); };
  });

  const historyFull = messages.length >= maxHistoryMessages;

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      <div className="partners" role="group" aria-label="Собеседник">{partners.map((person) => <button type="button" key={person.id} aria-pressed={partner === person.id} onClick={() => setPartner(person.id)}><img src={person.avatar} alt="" width="28" height="28" /><span><strong>{person.name}</strong><small>{person.description}</small></span></button>)}</div>
      <div className="speech" role="group" aria-label="Сложность речи"><button type="button" aria-pressed={speech === 'simple'} onClick={() => setSpeech('simple')}>Простая</button><button type="button" aria-pressed={speech === 'rich'} onClick={() => setSpeech('rich')}>Сложная</button></div>
      <button onClick={() => void exportConversation()} disabled={messages.length === 0}>Экспортировать разговор</button>
      {historyFull && <button onClick={startNewConversation}>Новый разговор</button>}
    </header>
    <section className="conversation" aria-live="polite">
      {messages.length === 0 && !draft ? <div className="empty"><p>Чтобы начать, скажите что-нибудь по-английски.</p>{warmup && <p className="warmup" lang="en">{warmup}</p>}<button type="button" className="copy" onClick={() => setWarmup((current) => nextWarmupTopic(current))}>{warmup ? 'Другой вопрос' : 'Предложить тему'}</button></div> : messages.map((message, index) => {
        const key = `${message.role}-${index}`;
        return <DialogueLine message={message} key={key} speaking={spokenKey === key} onSpeak={message.role === 'buddy' ? () => toggleVoice(key, message.text) : undefined} />;
      })}
      {draft && <article className="draft" aria-label="Черновик"><div className="label">Черновик</div><p lang="en">{draft}</p></article>}
      {status === 'waiting' && <p className="waiting">Buddy готовит ответ</p>}
    </section>
    <footer>{mics.length > 0 && <label className="mic-picker">Микрофон<select value={micId} onChange={(event) => setMicId(event.target.value)}>{mics.map((mic) => <option key={mic.deviceId} value={mic.deviceId}>{mic.label}</option>)}</select></label>}<div className={meterLive ? 'meter live' : 'meter'} role="meter" aria-label="Уровень микрофона" aria-valuemin={0} aria-valuemax={100} aria-valuenow={meterLive ? micLevel : 0}><span style={{ width: `${meterLive ? micLevel : 0}%` }} /></div><button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>{failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history, failedTurn.shownTranscript, failedTurn.partner)} disabled={status === 'waiting'}>Повторить</button>}{failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}<span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>{notice && <small>{notice}</small>}</footer>
  </main>;
}

function copyReplyText(text: string): Promise<void> {
  const bridge = window.buddyDesktop;
  if (bridge) return bridge.copyText(text);
  return navigator.clipboard.writeText(text);
}

function DialogueLine({ message, speaking, onSpeak }: { message: Message; speaking: boolean; onSpeak?: () => void }) {
  const speaker = message.role === 'buddy' ? partnerById(message.partner) : null;
  return <article className={`message ${message.role}`}>
    <div className="who">{speaker && <img className="avatar" src={speaker.avatar} alt="" width="28" height="28" />}<div className="label">{speaker ? speaker.name : 'Вы'}</div></div>
    <p lang="en">{message.text}</p>
    <div className="actions">
      {onSpeak && <button className="copy" type="button" aria-pressed={speaking} onClick={onSpeak}>{speaking ? 'Остановить' : 'Озвучить'}</button>}
      <button className="copy" type="button" onClick={() => void copyReplyText(message.text)}>Копировать</button>
    </div>
  </article>;
}
