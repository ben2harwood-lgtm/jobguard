"use client";

import { useEffect, useRef, useState } from "react";
import { cancelLocalSpeech, createLocalSpeechAdapter, LOCAL_SPEECH_DOWNLOAD_MIB } from "./local-speech";
import { hostedSpeechAvailable, hostedSpeechSupported, startHostedRecording, transcribeHostedClip, type HostedClip, type HostedRecording } from "./hosted-speech";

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
    case "denied": return `JobGuard can't use your microphone. To allow it, open this site's settings from the address bar, allow Microphone, then press ${startLabel} again. You can type the job below instead.`;
    case "no_microphone": return "No microphone found. You can type the job below instead.";
    case "no_speech": return `We didn't hear anything. Press ${startLabel} to try again, or type below.`;
    case "unsupported": return "Voice doesn't work in this browser. Type the job below. It works the same way.";
    case "failed": return "The microphone stopped. Your words so far are kept. You can try again or type.";
  }
}

export const HOSTED_FALLBACK_MESSAGE = (startLabel:string)=>`The speech service couldn't turn that into words, so voice now works on this device instead. Press ${startLabel} to say it again, or type below.`;

export type DictationMethod = "local" | "hosted";
/** hostedSpeech: only the practice spoken-quote screen opts in, and only when the server enabled it. Every other caller stays on-device. */
export const HOSTED_UNAVAILABLE_MESSAGE = (startLabel:string)=>`The speech service can't take another recording right now, so voice now works on this device instead. Press ${startLabel} to start, or type below.`;
export function LocalDictation({onUse,submitLabel,applyDisabled=false,startLabel="Talk through a quote",designed=false,hostedSpeech=false}:{onUse:(text:string,raw:string,method?:DictationMethod)=>void;submitLabel:string;applyDisabled?:boolean;startLabel?:string;designed?:boolean;hostedSpeech?:boolean}){
  const[adapter,setAdapter]=useState<LocalSpeechAdapter|null>(null),[availability,setAvailability]=useState<LocalAvailability|"checking">("installed"),[listening,setListening]=useState(false),[loading,setLoading]=useState(false),[interim,setInterim]=useState(""),[finalText,setFinalText]=useState(""),[message,setMessage]=useState("");
  const session=useRef<LocalSpeechSession|null>(null), seen=useRef(new Set<string>()),raw=useRef<string[]>([]);
  const recordingSnapshot=useRef({text:"",rawLength:0,hosted:false});
  const active=useRef(true), engine=useRef<LocalSpeechAdapter|null>(null), busy=useRef(false), stopped=useRef(false);
  // Hosted speech (V2-SQ-P) is used only when the server says it can take a clip now; otherwise the on-device path below runs.
  const[mode,setMode]=useState<"local"|"hosted">("local"),[transcribing,setTranscribing]=useState(false),[finishing,setFinishing]=useState(false);
  const hosted=useRef<HostedRecording|null>(null),hostedLimit=useRef(0),request=useRef<AbortController|null>(null),hostedUsed=useRef(false);
  const[pendingClip,setPendingClip]=useState<HostedClip|null>(null);
  useEffect(()=>{active.current=true;
    // Only test injection and the hosted-speech status are checked on mount. No permission, worker or model load.
    const injected=browserLocalSpeechAdapter();
    if(injected){setAdapter(injected);void injected.available().then(value=>{if(active.current)setAvailability(value)}).catch(()=>{if(active.current)setAvailability("unavailable")})}
    else if(hostedSpeech&&hostedSpeechSupported())void hostedSpeechAvailable().then(status=>{if(active.current&&status.available){hostedLimit.current=status.maxSeconds;setMode("hosted")}});
    return()=>{active.current=false;session.current?.cancel();cancelLocalSpeech(engine.current);session.current=null;hosted.current?.cancel();hosted.current=null;request.current?.abort()};
  },[]);
  const failed=(code:DictationFailure)=>setMessage(dictationMessage(code,startLabel));
  // One press: ask for the microphone, load the on-device model if needed, then listen.
  async function tapHosted(){
    busy.current=true;stopped.current=false;setLoading(true);
    // Ask again before each take, so a session that has used its clips is not invited to record one more.
    const status=await hostedSpeechAvailable();
    if(!active.current)return;
    if(!status.available){busy.current=false;setLoading(false);setMode("local");setMessage(HOSTED_UNAVAILABLE_MESSAGE(startLabel));return}
    hostedLimit.current=status.maxSeconds;
    if(stopped.current){busy.current=false;stopped.current=false;setLoading(false);setMessage("");return}
    let recording:HostedRecording|null=null,failure:DictationFailure|null=null;
    try{recording=await startHostedRecording(hostedLimit.current,()=>void stopHosted(true))}catch(error){failure=speechFailure(error)}
    busy.current=false;
    if(!active.current||stopped.current){recording?.cancel();stopped.current=false;if(active.current){setLoading(false);setMessage("")}return}
    setLoading(false);
    if(failure||!recording){failed(failure??"failed");return}
    hosted.current=recording;recordingSnapshot.current={text:finalText,rawLength:raw.current.length,hosted:hostedUsed.current};setInterim("");setListening(true);
  }
  // atLimit: the time limit stopped the recording, so nothing is sent until the person chooses to.
  async function stopHosted(atLimit=false){
    const recording=hosted.current;if(!recording)return;
    // The cancellation token exists before any await, so Cancel during Stop also prevents the upload.
    const controller=new AbortController();request.current=controller;
    // Until the clip is ready the screen stays busy (Start and Use disabled, Cancel offered), even at the time limit.
    hosted.current=null;setListening(false);setTranscribing(true);setFinishing(atLimit);
    const clip=await recording.stop();
    if(!active.current||controller.signal.aborted||request.current!==controller)return;
    setFinishing(false);
    if(!clip){request.current=null;setTranscribing(false);failed("no_speech");return}
    if(atLimit){request.current=null;setTranscribing(false);setPendingClip(clip);setMessage(`Recording stopped at ${Math.round(hostedLimit.current/60)} minutes. Send it to be turned into words, or discard it.`);return}
    await send(clip,controller);
  }
  async function sendPending(){
    const clip=pendingClip;if(!clip)return;
    setPendingClip(null);setMessage("");setTranscribing(true);
    const controller=new AbortController();request.current=controller;
    await send(clip,controller);
  }
  async function send(clip:HostedClip,controller:AbortController){
    const result=await transcribeHostedClip(clip,controller.signal);
    if(!active.current||controller.signal.aborted||request.current!==controller)return;
    request.current=null;setTranscribing(false);
    if(!result.ok){setMode("local");setMessage(HOSTED_FALLBACK_MESSAGE(startLabel));return}
    if(!result.text){failed("no_speech");return}
    hostedUsed.current=true;raw.current.push(result.text);setFinalText(old=>`${old}${old?" ":""}${result.text}`.trim());
  }
  async function tap(){
    if(busy.current||applyDisabled||listening||transcribing||pendingClip)return;
    setMessage("");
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
  function stopLoading(){stopped.current=true;cancelLocalSpeech(engine.current);setLoading(false);setMessage("")}
  // Drops only the clip waiting after the time limit; the words already in the box, and any edits to them, stay.
  function discardPending(){setPendingClip(null);setMessage("")}
  function cancelHosted(){hosted.current?.cancel();hosted.current=null;request.current?.abort();request.current=null;setTranscribing(false);setFinishing(false);setPendingClip(null)}
  function start(value:LocalSpeechAdapter){if(value.configuration.language!=="en-GB"||!value.configuration.processLocally||value.configuration.remoteFallback){setAvailability("unavailable");return}recordingSnapshot.current={text:finalText,rawLength:raw.current.length,hosted:hostedUsed.current};setMessage("");setInterim("");seen.current.clear();setListening(true);try{session.current=value.start({interim:setInterim,final:(text,id)=>{if(seen.current.has(id))return;seen.current.add(id);raw.current.push(text);setFinalText(old=>`${old}${old?" ":""}${text}`.trim());setInterim("")},error:code=>{session.current?.cancel();session.current=null;setListening(false);setInterim("");failed(listeningFailure(code))},end:()=>{session.current=null;setListening(false);setInterim("")}})}catch{cancelLocalSpeech(value);setListening(false);failed("failed")}}
  function stop(){if(hosted.current){void stopHosted();return}session.current?.stop();setInterim("")}
  function cancel(){
    // A hosted take adds words only when its answer arrives, so cancelling it keeps the words (and edits) already there.
    if(hosted.current||request.current||pendingClip){cancelHosted();setListening(false);setInterim("");return}
    cancelHosted();session.current?.cancel();session.current=null;setListening(false);setInterim("");setFinalText(recordingSnapshot.current.text);raw.current.length=recordingSnapshot.current.rawLength;hostedUsed.current=recordingSnapshot.current.hosted}
  const buttonClass=designed?"btn":undefined;
  const onDevice=mode==="local"||!!adapter;
  return <section className={designed?"dictation card card-body form":"dictation"} aria-label={onDevice?"On-device dictation":"Dictation"}>
    <h2>Say the job out loud</h2>
    {!onDevice?<p>Uses your microphone on this phone or computer. Your recording is sent to Cloudflare's speech service to be turned into words. JobGuard does not keep the recording. The words you check are sent to JobGuard when you press {submitLabel}.</p>:availability==="unavailable"?<p>{dictationMessage("unsupported",startLabel)}</p>:<p>Uses your microphone on this phone or computer. The voice model ({LOCAL_SPEECH_DOWNLOAD_MIB} MiB) downloads once, the first time. Your voice is turned into words on this device and no audio leaves it. The words you check are sent to JobGuard when you press {submitLabel}.</p>}
    <button type="button" className={buttonClass} disabled={applyDisabled||(onDevice&&(availability==="unavailable"||availability==="checking"))||listening||loading||transcribing||!!pendingClip} onClick={()=>void tap()}>{startLabel}</button>
    {loading&&<><p role="status">Getting the microphone ready…</p><button type="button" className={buttonClass} onClick={stopLoading}>Cancel</button></>}
    {/* A pending draft must never prevent stopping an already active microphone. */}
    {pendingClip&&<><button type="button" className={buttonClass} onClick={()=>void sendPending()}>Turn into words</button><button type="button" className={buttonClass} onClick={discardPending}>Discard recording</button></>}
    {transcribing&&<><p role="status">{finishing?"Finishing the recording…":"Turning your words into text…"}</p><button type="button" className={buttonClass} onClick={cancel}>Cancel dictation</button></>}
    {listening&&<><p>{onDevice?"Listening on this device":`Recording. Your words are turned into text when you stop. Recording stops by itself after ${Math.round(hostedLimit.current/60)} minutes.`}</p><p className="helper">Press Stop listening when you've finished. You check the words before they're used.</p><button type="button" className={buttonClass} onClick={stop}>Stop listening</button><button type="button" className={buttonClass} onClick={cancel}>Cancel dictation</button></>}
    {interim&&<p className="dictation-interim" data-testid="interim-transcript"><span>Provisional: </span>{interim}</p>}
    {finalText&&<><label htmlFor="dictation-final">Words to review</label><textarea id="dictation-final" disabled={applyDisabled} value={finalText} onChange={e=>{if(!applyDisabled)setFinalText(e.target.value)}}/><button type="button" className={buttonClass} disabled={applyDisabled} onClick={()=>{if(applyDisabled||transcribing)return;cancelHosted();session.current?.cancel();cancelLocalSpeech(engine.current);setListening(false);if(hostedUsed.current)onUse(finalText,raw.current.join(" "),"hosted");else onUse(finalText,raw.current.join(" "))}}>Use these words</button></>}
    {message&&<p role="status">{message}</p>}
  </section>;
}
