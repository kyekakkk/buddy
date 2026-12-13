'use client';

import { useEffect, useRef, useState } from 'react';

import { conversationMarkdown } from './conversation-export';
import { levelFromTimeDomain } from './mic-level';
import { nextWarmupTopic } from './warmup-topics';

declare global {
  interface Window {
    buddyDesktop?: { exportConversation: (markdown: string) => Promise<boolean> };
  }
}

type Message = { role: 'user' | 'buddy'; text: string };
type MicInput = { deviceId: string; label: string };
type Status = 'ready' | 'recording' | 'waiting';
type FailedTurn = { audio: Blob; history: Message[]; retryable: boolean };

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
  const [status, setStatus] = useState<Status>('ready');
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
    pendingStart.current = null;
    cancelled.current = true;
    const activeRecorder = recorder.current;
    if (activeRecorder?.state === 'recording') activeRecorder.stop();
    activeRecorder?.stream.getTracks().forEach((track) => track.stop());
    recorder.current = null;
    stopMeter();
    setStatus('ready');
    setNotice(message);
  };

  const sendTurn = async (audio: Blob, history: Message[] = messages) => {
    if (!audio.size) {
      setStatus('ready');
      setFailedTurn(null);
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    form.append('history', JSON.stringify(history));
    form.append('level', speechRef.current);
    setStatus('waiting');
    try {
      const response = await fetch('/v1/turns', { method: 'POST', body: form });
      if (!response.ok) {
        const retryableStatus = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
        throw new Error(retryableStatus ? 'temporary turn failure' : 'unusable recording');
      }
      const result = await response.json() as { transcript: string; reply: string };
      setMessages((current) => [...current, { role: 'user', text: result.transcript }, { role: 'buddy', text: result.reply }]);
      setFailedTurn(null);
      setStatus('ready');
      setNotice('Реплика обработана.');
    } catch (error) {
      const retryable = !(error instanceof Error && error.message === 'unusable recording');
      setFailedTurn({ audio, history: [...history], retryable });
      setStatus('ready');
      setNotice(retryable ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.');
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

  const startNewConversation = () => {
    setMessages([]);
    setFailedTurn(null);
    setNotice('Новый разговор начат.');
  };

  const startRecording = async (fromSpace = false) => {
    if (status !== 'ready' || messages.length >= maxHistoryMessages) {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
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
      const mediaRecorder = new MediaRecorder(stream);
      chunks.current = [];
      mediaRecorder.ondataavailable = (event) => { if (event.data.size) chunks.current.push(event.data); };
      mediaRecorder.onerror = () => {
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
    navigator.mediaDevices?.addEventListener('devicechange', onChange);
    return () => navigator.mediaDevices?.removeEventListener('devicechange', onChange);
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
      <div className="speech" role="group" aria-label="Сложность речи"><button type="button" aria-pressed={speech === 'simple'} onClick={() => setSpeech('simple')}>Простая</button><button type="button" aria-pressed={speech === 'rich'} onClick={() => setSpeech('rich')}>Сложная</button></div>
      <button onClick={() => void exportConversation()} disabled={messages.length === 0}>Экспортировать разговор</button>
      {historyFull && <button onClick={startNewConversation}>Новый разговор</button>}
    </header>
    <section className="conversation" aria-live="polite">
      {messages.length === 0 ? <div className="empty"><p>Чтобы начать, скажите что-нибудь по-английски.</p>{warmup && <p className="warmup" lang="en">{warmup}</p>}<button type="button" className="copy" onClick={() => setWarmup((current) => nextWarmupTopic(current))}>{warmup ? 'Другой вопрос' : 'Предложить тему'}</button></div> : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}><div className="label">{message.role === 'user' ? 'Вы' : 'Buddy'}</div><p lang="en">{message.text}</p><button className="copy" onClick={() => void navigator.clipboard.writeText(message.text)}>Копировать</button></article>)}
      {status === 'waiting' && <p className="waiting">Ждём ответ Buddy…</p>}
    </section>
    <footer>{mics.length > 0 && <label className="mic-picker">Микрофон<select value={micId} onChange={(event) => setMicId(event.target.value)}>{mics.map((mic) => <option key={mic.deviceId} value={mic.deviceId}>{mic.label}</option>)}</select></label>}<div className={meterLive ? 'meter live' : 'meter'} role="meter" aria-label="Уровень микрофона" aria-valuemin={0} aria-valuemax={100} aria-valuenow={meterLive ? micLevel : 0}><span style={{ width: `${meterLive ? micLevel : 0}%` }} /></div><button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={status === 'waiting' || historyFull}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>{failedTurn?.retryable && <button onClick={() => void sendTurn(failedTurn.audio, failedTurn.history)} disabled={status === 'waiting'}>Повторить</button>}{failedTurn && !failedTurn.retryable && <button onClick={() => setFailedTurn(null)} disabled={status === 'waiting'}>Записать заново</button>}<span>{status === 'recording' ? 'Говорите по-английски.' : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.'}</span>{notice && <small>{notice}</small>}</footer>
  </main>;
}
