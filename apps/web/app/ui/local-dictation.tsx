"use client";

import { useEffect, useRef, useState } from "react";
import { cancelLocalSpeech, createLocalSpeechAdapter, LOCAL_SPEECH_DOWNLOAD_MIB } from "./local-speech";
import { appendText, editSpans, joinParts, SpanBook, type UnsureSpan } from "./unsure-spans";
import { hostedSpeechAvailable, hostedSpeechBlocker, hostedSpeechSupported, primeHostedAudio, SPEECH_LEVEL, startHostedRecording, transcribeHostedClip, isLost, type HostedClip, type HostedPart, type HostedRecording } from "./hosted-speech";

export type LocalAvailability = "installed" | "downloadable" | "downloading" | "unavailable";
export type LocalSpeechSession = { stop():void; cancel():void };
export type LocalSpeechAdapter = {
  readonly configuration:{language:"en-GB";processLocally:true;remoteFallback:false};
  available():Promise<LocalAvailability>;
  install():Promise<boolean>;
  start(callbacks:{interim(text:string):void;final(text:string,eventId:string):void;error(code:string):void;end():void}):LocalSpeechSession;
};

declare global { interface Window { __JOBGUARD_SPEECH_ADAPTER__?:LocalSpeechAdapter } }

// Retain the deterministic contract hook; real engines are created only on a tap.
export function browserLocalSpeechAdapter(_discoverNative=true):LocalSpeechAdapter|null {
  return typeof window === "undefined" ? null : window.__JOBGUARD_SPEECH_ADAPTER__ ?? null;
}

export type DictationFailure = "denied" | "no_microphone" | "no_speech" | "unsupported" | "failed";
/** A refused or missing microphone, from the DOMException name; anything else stopped the microphone. */
export function speechFailure(error: unknown): DictationFailure {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "no_microphone";
  return "failed";
}
/** Recognition error codes reported during listening. */
export function listeningFailure(code: string): DictationFailure {
  if (code === "not-allowed" || code === "service-not-allowed") return "denied";
  if (code === "audio-capture") return "no_microphone";
  return code === "no-speech" ? "no_speech" : "failed";
}
export function dictationMessage(code: DictationFailure, startLabel = "Talk through a quote"): string {
  switch (code) {
    case "denied": return `Complete Works can't use your microphone. To allow it, open this site's settings from the address bar, allow Microphone, then press ${startLabel} again. You can type the job below instead.`;
    case "no_microphone": return "No microphone found. You can type the job below instead.";
    case "no_speech": return `We didn't hear anything. Press ${startLabel} to try again, or type below.`;
    case "unsupported": return "Voice doesn't work in this browser. Type the job below. It works the same way.";
    case "failed": return "The microphone stopped. Your words so far are kept. You can try again or type.";
  }
}

export const HOSTED_FALLBACK_MESSAGE = (startLabel:string)=>`The speech service couldn't turn that into words, so voice now works on this device instead. Press ${startLabel} to say it again, or type below.`;

export type DictationMethod = "local" | "hosted";
/** hostedSpeech: only the practice spoken-quote screen opts in, and only when the server enabled it. Every other caller stays on-device. */
export const HOSTED_NO_DATA_MESSAGE = (startLabel:string)=>`The recording isn't picking anything up on this device, so voice now works on this device instead. Press ${startLabel} to say it again, or type below.`;
export const HOSTED_QUIET_MESSAGE = "I can't hear you. Check the microphone is not muted, or type the job below.";
export const NO_MICROPHONE_MESSAGE = "This browser can't use the microphone. Open this page in Safari or Chrome, or type the job below.";
export const NO_RECORDER_MESSAGE = "This browser can't record for the speech service, so voice works on this device instead. It downloads a voice model the first time, which can take a minute.";
export const MIC_PERMISSION_MESSAGE = "Your browser is asking to use the microphone. Press Allow. If you see no question, open this page in Safari or Chrome.";
/** Seconds to wait for the microphone before explaining the permission question. */
export const MIC_PROMPT_SECONDS = 4;
/** How long the screen waits for the speech service status before using on-device voice. */
export const HOSTED_PROBE_TIMEOUT_MS = 4_000;
export const HOSTED_FINISH_LABEL = "Finish and show my words";
/** Seconds of no speech, after starting, before the screen says it can't hear anything. */
export const QUIET_SECONDS = 5;
type Take={controller:AbortController;next:number;appended:number;outstanding:number;results:Map<number,string|null>;words:(string|null)[];ended:boolean;discarded:boolean;clips:Map<number,HostedClip>;codes:Map<number,string>;retried:boolean;unsure:Map<number,UnsureSpan[]>};
/** A plain reason for each refusal the speech service can give; the code is shown beside it in small text. */
export function hostedFailureReason(code:string):string{
  switch(code){
    case "DAILY_ALLOWANCE_USED":return "Today's free speech allowance is used up.";
    case "TOO_MANY_CLIPS":return "You've recorded a lot in the last hour. Wait a few minutes and try again.";
    case "UNAUTHENTICATED":return "Your practice session has ended. Reload the page to start again.";
    case "SPEECH_TIMED_OUT":return "The speech service took too long to answer.";
    case "TIMEOUT":return "The speech service didn't answer in time.";
    case "RECORDING_FAILED":return "Part of the recording failed on this device.";
    case "NETWORK":return "The recording didn't reach the speech service. Check the internet connection.";
    case "UNREADABLE_AUDIO":case "UNSUPPORTED_AUDIO":case "INVALID_CLIP":case "CLIP_TOO_LARGE":case "CLIP_TOO_LONG":return "The speech service couldn't read this recording.";
    default:return "The speech service isn't working right now.";
  }
}
// Trying again cannot help these, so the screen goes straight to on-device voice (still saying why).
const NO_RETRY=new Set(["DAILY_ALLOWANCE_USED","UNAUTHENTICATED","RECORDING_FAILED"]);
export const MISSED_WORDS = "(missed a few words)";
/** The words of a take so far, in order; a clip that failed shows as a marker the person can fix in review. */
const spoken = (words:(string|null)[])=>words.map(word=>word===null?MISSED_WORDS:word.trim()).filter(Boolean).join(" ");
const clock = (seconds:number)=>`${Math.floor(seconds/60)}:${String(Math.floor(seconds%60)).padStart(2,"0")}`;
export const HOSTED_UNAVAILABLE_MESSAGE = (startLabel:string)=>`The speech service can't take another recording right now, so voice now works on this device instead. Press ${startLabel} to start, or type below.`;
/** H1 DK-06: after Stop, how long the on-device recogniser may take to hand over its last phrase before it is closed. Longer
 * than the on-device adapter's own 10 s drain (local-speech.ts), so a slow device's last phrase still lands; this is only the
 * backstop for a recogniser that never answers. */
export const LAST_PHRASE_WAIT_MS=12_000;
export const LAST_PHRASE_MISSING="Your last words may not have come through. Check the words below, or say the end again.";
export function LocalDictation({onUse,submitLabel,applyDisabled=false,designed=false,startLabel=designed?"Say the work":"Talk through a quote",hostedSpeech=false,typedInputId,onPending,hidden=false}:{onUse:(text:string,raw:string,method?:DictationMethod,unsure?:UnsureSpan[])=>void;submitLabel:string;applyDisabled?:boolean;startLabel?:string;designed?:boolean;hostedSpeech?:boolean;typedInputId?:string;/** Q144: told whether words are being heard or wait unused, so a form can hold its own save until they are used or dropped. */onPending?:(pending:boolean)=>void;/** H1 DK-07: while hidden the microphone stops, but words already heard stay to be used or dropped. */hidden?:boolean}){
  const[adapter,setAdapter]=useState<LocalSpeechAdapter|null>(null),[availability,setAvailability]=useState<LocalAvailability|"checking">("installed"),[listening,setListening]=useState(false),[loading,setLoading]=useState(false),[interim,setInterim]=useState(""),[finalText,setFinalText]=useState(""),[message,setMessage]=useState("");
  const session=useRef<LocalSpeechSession|null>(null), seen=useRef(new Set<string>()),raw=useRef<string[]>([]),book=useRef(new SpanBook());
  const recordingSnapshot=useRef({text:"",rawLength:0,hosted:false});
  const active=useRef(true), engine=useRef<LocalSpeechAdapter|null>(null), busy=useRef(false), stopped=useRef(false);
  // H1 DK-06: each on-device take has its own number, so a closed take's late callbacks change nothing.
  const run=useRef(0),[ending,setEnding]=useState(false),applyAfterEnd=useRef(false);
  // Hosted speech (V2-SQ-P) is used only when the server says it can take a clip now; otherwise the on-device path below runs.
  const[mode,setMode]=useState<"local"|"hosted">("local"),[transcribing,setTranscribing]=useState(false),[finishing,setFinishing]=useState(false);
  const hosted=useRef<HostedRecording|null>(null),hostedLimit=useRef(0),request=useRef<AbortController|null>(null),hostedUsed=useRef(false);
  const[pendingClip,setPendingClip]=useState<HostedClip|null>(null);
  const take=useRef<Take|null>(null),[liveWords,setLiveWords]=useState("");
  const[retry,setRetry]=useState<Take|null>(null),[failureCode,setFailureCode]=useState<string|null>(null);
  // Proof of hearing while a hosted take records: loudness, time so far, and whether it has been quiet too long.
  const[meter,setMeter]=useState<{level:number|null;elapsed:number;quiet:boolean;left:number}>({level:null,elapsed:0,quiet:false,left:0});
  const ticker=useRef<ReturnType<typeof setInterval>|null>(null);
  // The start button does nothing until the page is live, so it says so instead of swallowing a press.
  const[mounted,setMounted]=useState(false),[askingMic,setAskingMic]=useState(false);
  // The engine is chosen once, at the press, after the status answer (or its timeout); the listening screen follows the
  // engine actually started, never the mode, so a late status answer cannot relabel an on-device take as a recording.
  const[checking,setChecking]=useState(false),[engineUsed,setEngineUsed]=useState<"local"|"hosted"|null>(null);
  function stopTicker(){if(ticker.current)clearInterval(ticker.current);ticker.current=null}
  function startTicker(recording:HostedRecording){
    stopTicker();const started=Date.now();let heard=started;
    const tick=()=>{if(hosted.current!==recording){stopTicker();return}
      const now=Date.now(),level=recording.level();if(level!==null&&level>=SPEECH_LEVEL)heard=now;
      const elapsed=(now-started)/1000;
      setMeter({level,elapsed,quiet:level!==null&&now-heard>=QUIET_SECONDS*1000,left:Math.max(0,recording.stopsAfterSeconds-elapsed)})};
    tick();ticker.current=setInterval(tick,200);
    if(typeof document!=="undefined")setTimeout(()=>document.getElementById("voice-recording")?.scrollIntoView?.({block:"center",behavior:"smooth"}),0);
  }
  useEffect(()=>{active.current=true;setMounted(true);
    // Only test injection and the hosted-speech status are checked on mount. No permission, worker or model load.
    const injected=browserLocalSpeechAdapter();
    if(injected){setAdapter(injected);void injected.available().then(value=>{if(active.current)setAvailability(value)}).catch(()=>{if(active.current)setAvailability("unavailable")})}
    else if(hostedSpeech&&!hostedSpeechSupported()){const blocker=hostedSpeechBlocker();if(blocker)setMessage(blocker==="no_microphone"?NO_MICROPHONE_MESSAGE:NO_RECORDER_MESSAGE)}
    else if(hostedSpeech&&hostedSpeechSupported()){
      let settled=false;setChecking(true);
      const giveUp=setTimeout(()=>{if(!settled&&active.current){settled=true;setChecking(false)}},HOSTED_PROBE_TIMEOUT_MS);
      void hostedSpeechAvailable().then(status=>{if(settled||!active.current)return;settled=true;clearTimeout(giveUp);setChecking(false);if(status.available){hostedLimit.current=status.maxSeconds;setMode("hosted")}});
    }
    return()=>{active.current=false;stopTicker();session.current?.cancel();cancelLocalSpeech(engine.current);session.current=null;hosted.current?.cancel();hosted.current=null;request.current?.abort()};
  },[]);
  const[usedText,setUsedText]=useState("");
  const pendingWords=listening||loading||transcribing||!!pendingClip||(finalText.trim()!==""&&finalText!==usedText);
  useEffect(()=>{onPending?.(pendingWords);},[pendingWords,onPending]);
  const failed=(code:DictationFailure)=>setMessage(dictationMessage(code,startLabel));
  // One press: ask for the microphone, load the on-device model if needed, then listen.
  async function tapHosted(){
    // Before any await: iPhone Safari only starts audio processing (the meter) inside the tap itself.
    primeHostedAudio();
    busy.current=true;stopped.current=false;setLoading(true);
    // Ask again before each take, so a session that has used its clips is not invited to record one more.
    const status=await hostedSpeechAvailable();
    if(!active.current)return;
    if(!status.available){busy.current=false;setLoading(false);setMode("local");setMessage(HOSTED_UNAVAILABLE_MESSAGE(startLabel));return}
    hostedLimit.current=status.maxSeconds;
    if(stopped.current){busy.current=false;stopped.current=false;setLoading(false);setMessage("");return}
    let recording:HostedRecording|null=null,failure:DictationFailure|null=null;
    // A microphone question the person can't see (or an in-app browser) leaves the request waiting: explain after 4 s.
    const asking=setTimeout(()=>{if(active.current&&!stopped.current)setAskingMic(true)},MIC_PROMPT_SECONDS*1000);
    const t=newTake();
    try{recording=await startHostedRecording(hostedLimit.current,()=>void stopHosted(true),()=>noData(recording),clip=>sendPart(t,clip))}catch(error){failure=speechFailure(error)}
    clearTimeout(asking);if(active.current)setAskingMic(false);
    busy.current=false;
    if(!active.current||stopped.current){recording?.cancel();t.controller.abort();if(take.current===t){take.current=null;request.current=null}stopped.current=false;if(active.current){setLoading(false);setMessage("")}return}
    setLoading(false);
    if(failure||!recording){take.current=null;request.current=null;failed(failure??"failed");return}
    hosted.current=recording;recordingSnapshot.current={text:finalText,rawLength:raw.current.length,hosted:hostedUsed.current};setInterim("");setEngineUsed("hosted");setListening(true);startTicker(recording);
  }
  // The recorder gave no audio at all: drop the take (nothing is sent) and use on-device voice instead.
  function noData(recording:HostedRecording|null){
    if(!recording||hosted.current!==recording)return;
    stopTicker();recording.cancel();hosted.current=null;take.current?.controller.abort();take.current=null;request.current=null;setLiveWords("");setListening(false);setMode("local");setMessage(HOSTED_NO_DATA_MESSAGE(startLabel));
  }
  // One hosted take: its clips (one per phrase) are sent as they end and their words shown in order as they come back.
  function newTake():Take{setRetry(null);const t:Take={controller:new AbortController(),next:0,appended:0,outstanding:0,results:new Map(),words:[],ended:false,discarded:false,clips:new Map(),codes:new Map(),retried:false,unsure:new Map()};take.current=t;request.current=t.controller;setLiveWords("");return t}
  function sendPart(t:Take,part:HostedPart){
    // A phrase whose recorder failed has no audio to send: it takes its place in order as missed words.
    if(isLost(part)){const n=t.next++;t.codes.set(n,"RECORDING_FAILED");t.results.set(n,null);appendReady(t);maybeFinish(t);return}
    const clip=part;
    const n=t.next++;t.outstanding++;t.clips.set(n,clip);
    // A phrase that fails is sent once more by itself before it counts as missed.
    const once=()=>transcribeHostedClip(clip,t.controller.signal);
    void once().then(first=>first.ok||t.controller.signal.aborted?first:once()).then(result=>{
      if(!active.current||take.current!==t||t.controller.signal.aborted)return;
      // The meter is feedback, not proof: a quiet phrase is sent like any other, and if it fails it is shown as missed.
      if(result.ok){t.clips.delete(n);t.unsure.set(n,result.unsure??[])}else t.codes.set(n,result.code??"BAD_ANSWER");
      t.results.set(n,result.ok?result.text:null);t.outstanding--;
      appendReady(t);maybeFinish(t);
    });
  }
  function appendReady(t:Take){
    while(t.results.has(t.appended)){t.words.push(t.results.get(t.appended)!);t.results.delete(t.appended);t.appended++}
    setLiveWords(spoken(t.words));
  }
  function maybeFinish(t:Take){
    if(take.current!==t||!t.ended||t.outstanding>0)return;
    request.current=null;setTranscribing(false);setLiveWords("");
    const kept=[...t.clips.keys()].map(n=>t.codes.get(n)).filter((c):c is string=>c!==undefined);
    const code=kept[0]??[...t.codes.values()][0]??null;setFailureCode(code);
    if(t.words.length===0){take.current=null;if(!t.discarded)failed("no_speech");return}
    // Every clip failed: say why, keep the recording, and offer one resend before voice moves to this device.
    if(t.words.every(word=>word===null)){
      // HS-05: the resend is offered when any kept clip failed in a way a resend can fix, even if an earlier part of the
      // take was lost on the device (RECORDING_FAILED first); the lost part stays a missed-words marker.
      const resend=kept.find(c=>!NO_RETRY.has(c));
      if(!t.retried&&resend){setFailureCode(resend);setRetry(t);setMessage(hostedFailureReason(resend));return}
      take.current=null;setRetry(null);setMode("local");setMessage(`${hostedFailureReason(code??"")} ${HOSTED_FALLBACK_MESSAGE(startLabel)}`);return}
    take.current=null;setRetry(null);
    // Q134: the same words as spoken(t.words), with each clip's unsure figure spans placed in them.
    const joined=joinParts(t.words.map((word,n)=>word===null?null:{text:word,spans:t.unsure.get(n)??[]}),MISSED_WORDS),text=joined.text;
    if(code)setMessage(`${hostedFailureReason(code)} Some words were missed; you can fix them below.`);
    if(!text){failed("no_speech");return}
    hostedUsed.current=true;raw.current.push(text);setFinalText(old=>{const next=appendText(old,book.current.get(old),text,joined.spans);book.current.set(next.text,next.spans);return next.text});
  }
  // atLimit: the time limit stopped the recording, so its last clip is sent only if the person chooses to.
  async function stopHosted(atLimit=false){
    const recording=hosted.current,t=take.current;if(!recording||!t)return;
    // Until the last clip is ready the screen stays busy (Start and Use disabled, Cancel offered), even at the time limit.
    hosted.current=null;stopTicker();setListening(false);setTranscribing(true);setFinishing(atLimit);
    const clip=await recording.stop();
    if(!active.current||t.controller.signal.aborted||take.current!==t)return;
    setFinishing(false);
    if(clip&&atLimit&&!isLost(clip)){setTranscribing(false);setPendingClip(clip);setMessage(`Recording stopped at ${Math.round(hostedLimit.current/60)} minutes. Send the last part to be turned into words, or discard it.`);return}
    if(clip)sendPart(t,clip);
    t.ended=true;maybeFinish(t);
  }
  // One resend of the clips that failed, with the same recording; a second failure moves voice to this device.
  function retryTake(){
    const t=retry;if(!t||take.current!==t)return;
    setRetry(null);setMessage("");setFailureCode(null);setTranscribing(true);t.retried=true;request.current=t.controller;
    for(const [n,clip] of [...t.clips]){
      const prev=t.codes.get(n);
      if(prev!==undefined&&NO_RETRY.has(prev)){t.clips.delete(n);continue}
      t.outstanding++;
      void transcribeHostedClip(clip,t.controller.signal).then(result=>{
        if(!active.current||take.current!==t||t.controller.signal.aborted)return;
        if(result.ok){t.words[n]=result.text;t.unsure.set(n,result.unsure??[]);t.codes.delete(n);t.clips.delete(n)}else t.codes.set(n,result.code??"BAD_ANSWER");
        t.outstanding--;maybeFinish(t);
      });
    }
    maybeFinish(t);
  }
  function useDeviceInstead(){const t=retry;setRetry(null);setFailureCode(null);if(t){t.controller.abort();if(take.current===t)take.current=null}setMode("local");setMessage(HOSTED_FALLBACK_MESSAGE(startLabel))}
  function sendPending(){
    const clip=pendingClip,t=take.current;if(!clip||!t)return;
    setPendingClip(null);setMessage("");setTranscribing(true);
    sendPart(t,clip);t.ended=true;maybeFinish(t);
  }
  async function tap(){
    if(busy.current||checking||applyDisabled||listening||transcribing||pendingClip)return;
    setMessage("");setFailureCode(null);if(retry){retry.controller.abort();if(take.current===retry)take.current=null;setRetry(null)}
    if(mode==="hosted"&&!adapter){await tapHosted();return}
    if(adapter&&availability==="installed"){start(adapter);return}
    const value=adapter??createLocalSpeechAdapter(percent=>{if(active.current)setMessage(`Loading on-device voice: ${percent}%`)});
    if(!value){setAvailability("unavailable");return}
    if(!adapter)engine.current=value;
    busy.current=true;stopped.current=false;setLoading(true);
    let failure:DictationFailure|null=null;
    try{if(!await value.install())failure="failed"}catch(error){failure=speechFailure(error)}
    busy.current=false;
    if(!active.current){cancelLocalSpeech(value);return}
    setLoading(false);
    if(stopped.current){stopped.current=false;setMessage("");return}
    if(failure){failed(failure);return}
    if(adapter)setAvailability("installed");
    start(value);
  }
  function stopLoading(){stopped.current=true;setAskingMic(false);cancelLocalSpeech(engine.current);setLoading(false);setMessage("")}
  // Drops only the clip waiting after the time limit; the words already in the box, and any edits to them, stay.
  // Earlier phrases may still be turning into words: the screen stays busy until they are in, so none is dropped.
  function discardPending(){setPendingClip(null);setMessage("");const t=take.current;if(t){t.ended=true;t.discarded=true;setTranscribing(true);maybeFinish(t)}}
  function cancelHosted(){stopTicker();setRetry(null);hosted.current?.cancel();hosted.current=null;request.current?.abort();request.current=null;take.current=null;setLiveWords("");setTranscribing(false);setFinishing(false);setPendingClip(null)}
  function start(value:LocalSpeechAdapter){if(value.configuration.language!=="en-GB"||!value.configuration.processLocally||value.configuration.remoteFallback){setAvailability("unavailable");return}recordingSnapshot.current={text:finalText,rawLength:raw.current.length,hosted:hostedUsed.current};setMessage("");setInterim("");seen.current.clear();setEngineUsed("local");setListening(true);setEnding(false);const mine=++run.current;try{session.current=value.start({interim:text=>{if(run.current===mine)setInterim(text)},final:(text,id)=>{if(run.current!==mine||seen.current.has(id))return;seen.current.add(id);raw.current.push(text);setFinalText(old=>{const next=appendText(old,book.current.get(old),text,[]);book.current.set(next.text,next.spans);return next.text});setInterim("")},error:code=>{if(run.current!==mine)return;applyAfterEnd.current=false;session.current?.cancel();session.current=null;setListening(false);setEnding(false);setInterim("");failed(listeningFailure(code))},end:()=>{if(run.current!==mine)return;session.current=null;setListening(false);setEnding(false);setInterim("")}})}catch{cancelLocalSpeech(value);setListening(false);failed("failed")}}
  // H1 DK-06: Stop asks the recogniser to finish; Use waits until its last phrase is in. One that never ends is closed after
  // LAST_PHRASE_WAIT_MS, keeping the words already heard.
  function stop(){if(hosted.current){void stopHosted();return}setInterim("");const open=session.current;if(!open)return;setEnding(true);open.stop();const mine=run.current;
    setTimeout(()=>{if(!active.current||run.current!==mine||session.current!==open)return;applyAfterEnd.current=false;run.current++;open.cancel();session.current=null;setListening(false);setEnding(false);setInterim("");setMessage(LAST_PHRASE_MISSING)},LAST_PHRASE_WAIT_MS)}
  // Use while still listening asks the recogniser to finish (as Stop does) and uses the words once its last phrase is in.
  // A recogniser closed by the backstop, an error or Cancel, or a form that became busy meanwhile, leaves the words to check instead.
  function applyWords(){setUsedText(finalText);cancelHosted();run.current++;session.current?.cancel();cancelLocalSpeech(engine.current);setListening(false);if(hostedUsed.current){const unsure=book.current.get(finalText);if(unsure.length)onUse(finalText,raw.current.join(" "),"hosted",unsure);else onUse(finalText,raw.current.join(" "),"hosted")}else onUse(finalText,raw.current.join(" "))}
  useEffect(()=>{if(listening||!applyAfterEnd.current)return;applyAfterEnd.current=false;if(!applyDisabled&&finalText.trim()!==""&&finalText!==usedText)applyWords();},[listening]);
  // H1 DK-07: hiding the panel (switching to Scope) stops the microphone, or a start still getting ready, and keeps the words.
  useEffect(()=>{if(!hidden)return;if(loading)stopLoading();else stop();},[hidden]);
  function cancel(){
    // A hosted take adds words only when its answer arrives, so cancelling it keeps the words (and edits) already there.
    if(hosted.current||request.current||pendingClip){cancelHosted();setListening(false);setInterim("");return}
    applyAfterEnd.current=false;cancelHosted();run.current++;session.current?.cancel();session.current=null;setListening(false);setEnding(false);setInterim("");setFinalText(recordingSnapshot.current.text);raw.current.length=recordingSnapshot.current.rawLength;hostedUsed.current=recordingSnapshot.current.hosted}
  const buttonClass=designed?"btn":undefined;
  const finishLabel=designed?HOSTED_FINISH_LABEL:"Stop listening";
  const banner={padding:"16px",borderRadius:12,border:"2px solid #1f8f4e",margin:"12px 0"} as const;
  const onDevice=mode==="local"||!!adapter;
  const recordingHosted=listening&&engineUsed==="hosted";
  return <section className={designed?"dictation card card-body form":"dictation"} aria-label={onDevice?"On-device dictation":"Dictation"}>
    <h2>Say the job out loud</h2>
    {!onDevice?<p>Uses your microphone on this phone or computer. Your recording is sent to Cloudflare's speech service to be turned into words. Complete Works does not keep the recording. The words you check are sent to Complete Works when you press {submitLabel}.</p>:availability==="unavailable"?<p>{dictationMessage("unsupported",startLabel)}</p>:<p>Uses your microphone on this phone or computer. The voice model ({LOCAL_SPEECH_DOWNLOAD_MIB} MiB) downloads once, the first time. Your voice is turned into words on this device and no audio leaves it. The words you check are sent to Complete Works when you press {submitLabel}.</p>}
    {typedInputId&&<button type="button" className={buttonClass} disabled={applyDisabled||listening||loading||transcribing||!!pendingClip} onClick={()=>document.getElementById(typedInputId)?.focus()}>Type it instead</button>}
    {loading&&<><p role="status">{askingMic?MIC_PERMISSION_MESSAGE:"Getting the microphone ready…"}</p><button type="button" className={buttonClass} onClick={stopLoading}>Cancel</button></>}
    {/* A pending draft must never prevent stopping an already active microphone. */}
    {pendingClip&&<><button type="button" className={buttonClass} onClick={()=>void sendPending()}>Turn into words</button><button type="button" className={buttonClass} onClick={discardPending}>Discard recording</button></>}
    {transcribing&&<><p role="status">{finishing?"Finishing the recording…":"Turning your words into text…"}</p><button type="button" className={buttonClass} onClick={cancel}>Cancel dictation</button></>}
    {listening&&!recordingHosted&&ending&&<><p role="status">Finishing your last words…</p><button type="button" className={buttonClass} onClick={cancel}>Cancel dictation</button></>}
    {listening&&!recordingHosted&&!ending&&<><div id="voice-recording" role="status" style={banner}><strong style={{fontSize:"1.4rem"}}>Listening on this device</strong></div><p className="helper">Press {finishLabel} when you've finished. You check the words before they're used.</p><button type="button" className={buttonClass} onClick={cancel}>Cancel dictation</button></>}
    {recordingHosted&&<>
      <div id="voice-recording" style={banner}><strong style={{fontSize:"1.4rem"}}>Recording <span data-testid="recording-time">{clock(meter.elapsed)}</span></strong>{meter.left<20?<span> · {clock(meter.left)} left</span>:null}</div>
      <p>Recording stops by itself after {Math.round(hostedLimit.current/60)} minutes.</p>
      {/* Loudness from the microphone on this device; nothing is sent for this. */}
      <div role="img" data-testid="voice-meter" aria-label={meter.level===null?"Recording":meter.level>=SPEECH_LEVEL?"Hearing you":"Not hearing anything"} style={{height:44,borderRadius:8,background:"rgba(127,127,127,0.18)",overflow:"hidden"}}><div style={{height:"100%",width:`${Math.round((meter.level??0)*100)}%`,background:meter.level!==null&&meter.level>=SPEECH_LEVEL?"#1f8f4e":"#8a8a8a",transition:"width 120ms linear"}}/></div>
      {meter.quiet&&<p role="status">{HOSTED_QUIET_MESSAGE}</p>}
      <p className="helper">Your words appear when you press {HOSTED_FINISH_LABEL}. You check them before they're used.</p>
      <button type="button" className={buttonClass} onClick={cancel}>Cancel dictation</button></>}
    {liveWords&&<div data-testid="words-so-far" aria-live="polite"><strong>Words so far</strong><p>{liveWords}</p></div>}
    {interim&&<p className="dictation-interim" data-testid="interim-transcript"><span>Provisional: </span>{interim}</p>}
    {message&&<p role="status">{message}{failureCode&&<> <small data-testid="speech-code">Code: {failureCode}</small></>}</p>}
    {retry&&<><button type="button" className={buttonClass} onClick={retryTake}>Try again</button><button type="button" className={buttonClass} onClick={useDeviceInstead}>Use on-device voice instead</button></>}
    {(!designed||!listening)&&!recordingHosted&&<button type="button" className={designed?"btn primary":buttonClass} style={designed?{minHeight:48}:undefined} disabled={!mounted||checking||applyDisabled||(onDevice&&(availability==="unavailable"||availability==="checking"))||listening||loading||transcribing||!!pendingClip} onClick={()=>void tap()}>{mounted&&!checking?startLabel:"Getting ready…"}</button>}
    {finalText&&<><label htmlFor="dictation-final">Words to review</label><textarea id="dictation-final" disabled={applyDisabled} value={finalText} onChange={e=>{if(applyDisabled)return;const next=e.target.value;book.current.set(next,editSpans(finalText,next,book.current.get(finalText)));setFinalText(next)}}/><button type="button" className={designed?"btn primary":buttonClass} style={designed?{minHeight:48}:undefined} disabled={applyDisabled||(designed&&listening)||recordingHosted||ending||transcribing||!!pendingClip} onClick={()=>{if(applyDisabled||(designed&&listening)||recordingHosted||ending||transcribing||pendingClip)return;if(listening){applyAfterEnd.current=true;stop();return}applyWords()}}>Use these words</button></>}
    {listening&&!ending&&<button type="button" className={designed?"btn primary":buttonClass} style={designed?{minHeight:48}:undefined} onClick={stop}>{recordingHosted?HOSTED_FINISH_LABEL:finishLabel}</button>}
  </section>;
}
