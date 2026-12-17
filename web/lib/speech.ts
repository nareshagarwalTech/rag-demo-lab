"use client";
/** Speech in the browser, no server and no install: dictation with the Web Speech API's
 *  SpeechRecognition (Chrome and Edge send the audio to their speech service; Safari uses Apple's),
 *  and read-aloud with speechSynthesis (voices built into the operating system). */
import { useCallback, useEffect, useRef, useState } from "react";

type RecResult = { isFinal: boolean; 0: { transcript: string } };
type RecEvent = { resultIndex: number; results: ArrayLike<RecResult> };
type Recognition = {
  lang: string; continuous: boolean; interimResults: boolean;
  onresult: ((e: RecEvent) => void) | null; onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  start: () => void; stop: () => void; abort: () => void;
};
type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

export const ERRORS: Record<string, string> = {
  "not-allowed": "Microphone blocked: allow it for this site in the browser's address bar, then try again.",
  "service-not-allowed": "The browser's speech service is turned off or unavailable.",
  "no-speech": "No speech heard. Click the mic and speak.",
  "audio-capture": "No microphone found.",
  network: "The browser's speech service couldn't be reached (it needs the internet).",
};

/** Dictation: start() listens, words arrive as they are recognised; when you stop talking (or click
 *  again) onDone gets the whole transcript. */
export function useDictation(onDone: (text: string) => void) {
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<Recognition | null>(null);
  const finalText = useRef("");
  const done = useRef(onDone);
  done.current = onDone;

  useEffect(() => { setSupported(!!recognitionCtor()); }, []);
  useEffect(() => () => rec.current?.abort(), []);

  const start = useCallback(() => {
    const Ctor = recognitionCtor(); if (!Ctor) return;
    stopSpeaking();                       // talking over the assistant interrupts it
    const r = new Ctor();
    r.lang = navigator.language || "en-US";
    r.continuous = false;                 // stops by itself after a pause
    r.interimResults = true;
    finalText.current = ""; setInterim(""); setError(null);
    r.onresult = (e) => {
      let live = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) finalText.current += t; else live += t;
      }
      setInterim((finalText.current + live).trim());
    };
    r.onerror = (e) => { if (e.error !== "aborted") setError(ERRORS[e.error] || `Speech error: ${e.error}`); };
    r.onend = () => {
      setListening(false); setInterim("");
      const text = finalText.current.trim();
      if (text) done.current(text);
    };
    rec.current = r;
    r.start(); setListening(true);
  }, []);
  const stop = useCallback(() => rec.current?.stop(), []);
  return { supported, listening, interim, error, start, stop };
}

/** What a voice should not say: citation markers, Markdown, links and code fences. */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " (code shown on screen) ")
    .replace(/\[(\d+(?:\s*,\s*\d+)*)\]/g, "")          // [1], [1, 2]
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")             // [text](url) -> text
    .replace(/https?:\/\/\S+/g, "a link")
    .replace(/[*_#>`|]/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/^\s*\d{1,2}\.\s+/gm, "")                  // "1. " list numbers
    .replace(/\s+/g, " ")
    .trim();
}

export function speechSupported(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window;
}
export function stopSpeaking() {
  if (speechSupported()) window.speechSynthesis.cancel();
}

/** Reads an answer aloud while it streams: each finished sentence is queued as soon as it arrives,
 *  so the voice starts after the first sentence, not after the whole answer. */
export class Speaker {
  private buf = "";
  private spoken = 0;
  constructor(private voice?: SpeechSynthesisVoice | null, private rate = 1.05) { stopSpeaking(); }

  feed(chunk: string) {
    this.buf += chunk;
    // a sentence ends at . ! ? followed by white space, or at a blank line; a list number ("1.")
    // at the start of a line is not a sentence end
    const re = /[\s\S]*?(?:(?<!(?:^|\n)\s*\d{1,2})[.!?](?=\s)|\n\n)/g;
    let m: RegExpExecArray | null, last = 0;
    while ((m = re.exec(this.buf)) && m[0]) { this.say(m[0]); last = re.lastIndex; }
    this.buf = this.buf.slice(last);
  }
  /** The stream is over: say what is left, or the whole answer if nothing streamed (a cached or
   *  refused answer arrives in one piece). */
  finish(fullAnswer?: string) {
    if (this.spoken === 0 && fullAnswer) { this.buf = ""; this.say(fullAnswer); return; }
    if (this.buf.trim()) this.say(this.buf);
    this.buf = "";
  }
  private say(text: string) {
    const t = speakable(text);
    if (!t || !speechSupported()) return;
    const u = new SpeechSynthesisUtterance(t);
    if (this.voice) u.voice = this.voice;
    u.rate = this.rate;
    window.speechSynthesis.speak(u);
    this.spoken++;
  }
}

/** The voices this browser offers in the page's language (they load asynchronously). */
export function useVoices() {
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  useEffect(() => {
    if (!speechSupported()) return;
    const load = () => {
      const lang = (navigator.language || "en").slice(0, 2);
      setVoices(window.speechSynthesis.getVoices().filter((v) => v.lang.startsWith(lang)));
    };
    load();
    window.speechSynthesis.addEventListener("voiceschanged", load);
    return () => window.speechSynthesis.removeEventListener("voiceschanged", load);
  }, []);
  return voices;
}
