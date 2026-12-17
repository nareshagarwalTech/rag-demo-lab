"use client";
import { useEffect, useState } from "react";
import InfoTip from "./InfoTip";
import { Speaker, speechSupported, stopSpeaking, useDictation, useVoices } from "@/lib/speech";

export type SpeechPrefs = { readAloud: boolean; autoSend: boolean; voice: string };
const KEY = "rag-lab-speech";
const DEFAULTS: SpeechPrefs = { readAloud: false, autoSend: false, voice: "" };

/** Speech settings, kept in this browser (localStorage) and shared live by every ask box: changing a
 *  switch in one tab changes it everywhere. */
const listeners = new Set<(p: SpeechPrefs) => void>();
let shared: SpeechPrefs | null = null;
function load(): SpeechPrefs {
  if (shared) return shared;
  try { shared = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || "{}") }; } catch { shared = { ...DEFAULTS }; }
  return shared!;
}
export function useSpeechPrefs() {
  const [prefs, setPrefs] = useState<SpeechPrefs>(DEFAULTS);
  useEffect(() => {
    setPrefs(load());
    listeners.add(setPrefs);
    return () => { listeners.delete(setPrefs); };
  }, []);
  const update = (p: Partial<SpeechPrefs>) => {
    shared = { ...load(), ...p };
    try { localStorage.setItem(KEY, JSON.stringify(shared)); } catch { /* private mode */ }
    listeners.forEach((fn) => fn(shared!));
  };
  return [prefs, update] as const;
}

/** A Speaker for one answer when read-aloud is on, else null. */
export function newSpeaker(prefs: SpeechPrefs): Speaker | null {
  if (!prefs.readAloud || !speechSupported()) return null;
  const voice = window.speechSynthesis.getVoices().find((v) => v.voiceURI === prefs.voice) || null;
  return new Speaker(voice);
}

/** Mic button and speech options for an ask box. onText gets the dictated words; when "send when I
 *  stop talking" is on, onSend runs the question straight away. */
export default function SpeechControls({ prefs, setPrefs, onText, onSend, disabled }: {
  prefs: SpeechPrefs; setPrefs: (p: Partial<SpeechPrefs>) => void;
  onText: (text: string) => void; onSend: (text: string) => void; disabled?: boolean;
}) {
  const dict = useDictation((text) => { onText(text); if (prefs.autoSend) onSend(text); });
  const voices = useVoices();
  const [canSpeak, setCanSpeak] = useState(false);
  useEffect(() => { setCanSpeak(speechSupported()); }, []);

  return (
    <div className="speech-row">
      {dict.supported ? (
        <button type="button" className={`btn small mic ${dict.listening ? "on" : ""}`} disabled={disabled && !dict.listening}
          onClick={() => (dict.listening ? dict.stop() : dict.start())}
          title={dict.listening ? "Listening: click to stop" : "Dictate the question"}
          aria-label={dict.listening ? "Stop dictation" : "Dictate the question"} aria-pressed={dict.listening}>
          <span className="mic-dot" aria-hidden /> {dict.listening ? "Listening…" : "Dictate"}
        </button>
      ) : (
        <span className="tiny faint" title="SpeechRecognition is in Chrome, Edge and Safari">Dictation isn&apos;t available in this browser</span>
      )}
      {canSpeak && (
        <>
          <label className="row tiny" style={{ gap: 4 }}>
            <input type="checkbox" style={{ width: "auto" }} checked={prefs.readAloud}
              onChange={(e) => { setPrefs({ readAloud: e.target.checked }); if (!e.target.checked) stopSpeaking(); }} />
            Read answers aloud
          </label>
          {dict.supported && (
            <label className="row tiny" style={{ gap: 4 }} title="Talk mode: with read-aloud on too, it's a spoken conversation">
              <input type="checkbox" style={{ width: "auto" }} checked={prefs.autoSend}
                onChange={(e) => setPrefs({ autoSend: e.target.checked })} />
              Send when I stop talking
            </label>
          )}
          {prefs.readAloud && voices.length > 1 && (
            <select className="tiny" style={{ width: "auto", maxWidth: 200 }} value={prefs.voice}
              onChange={(e) => setPrefs({ voice: e.target.value })} aria-label="Voice">
              <option value="">Default voice</option>
              {voices.map((v) => <option key={v.voiceURI} value={v.voiceURI}>{v.name}</option>)}
            </select>
          )}
          {prefs.readAloud && <button type="button" className="btn small ghost" onClick={stopSpeaking} title="Stop reading">Stop voice</button>}
        </>
      )}
      <InfoTip wide>
        <b>Speech</b>
        <span className="tip-row"><span className="tip-k">Dictate</span>Speak the question; it appears in the box to check before you run it.
          Uses the browser&apos;s speech recognition: Chrome and Edge send the audio to Google or Microsoft to transcribe, Safari to Apple.
          Nothing is stored by the lab. Exact terms like error codes may need fixing by hand.</span>
        <span className="tip-row"><span className="tip-k">Read aloud</span>Reads the answer as it streams, a sentence at a time, with your
          computer&apos;s own voices (no audio leaves the browser). Citation markers, links and code are skipped. Talking or Stop voice interrupts it.</span>
        <span className="tip-row"><span className="tip-k">Talk mode</span>Turn on both switches: speak, and the answer is read back.</span>
        <span className="tip-row"><span className="tip-k">Access</span>Speech only replaces typing: the question still runs as the chosen persona, through the same access rules.</span>
      </InfoTip>
      {dict.listening && <span className="tiny muted grow">{dict.interim || "Speak now…"}</span>}
      {dict.error && <span className="tiny bad-text grow">{dict.error}</span>}
    </div>
  );
}
