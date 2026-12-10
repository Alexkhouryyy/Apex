/* The compact client uses Apex's existing provider, memory and safety gates. */
(() => {
  'use strict';
  const els = Object.fromEntries([...document.querySelectorAll('[id]')].map(el => [el.id, el]));
  const $ = id => els[id];
  const root = $('companion');
  // --- Voice-turn timing (Pillar 1, docs/APEX_V2_PLAN.md) -------------------
  // Every stage is ms since you STOPPED TALKING, on one performance.now()
  // clock, so "Celine takes minutes" becomes a line saying which stage the
  // minutes are in. Measurement only: nothing here changes what a turn does.
  let timing = null;
  function timingStart(mode, speechEnd) {
    timing = {mode, t0: speechEnd, stages: {}, awaitingSend: true};
  }
  function mark(stage) {
    if (timing && !(stage in timing.stages)) timing.stages[stage] = Math.max(0, performance.now() - timing.t0);
  }
  function serverTiming(response, name, key) {
    if (!timing || key in timing.stages) return;
    const m = new RegExp(`(?:^|,)\\s*${name};dur=([0-9.]+)`).exec(response.headers.get('Server-Timing') || '');
    if (m) timing.stages[key] = Number(m[1]);
  }
  function timingLine(st) {
    const s = ms => ms == null ? '—' : (ms / 1000).toFixed(1) + 's';
    const head = st.first_sound != null ? `First sound after ${s(st.first_sound)}` : 'No sound this turn';
    return `${head} · transcript ${s(st.stt_done)} · first word ${s(st.first_token)} · ` +
      `reply written ${s(st.reply_done)} · voice ready ${s(st.tts_ready)}`;
  }
  async function timingFinish() {
    const t = timing; timing = null;
    if (!t || !Object.keys(t.stages).length) return;
    $('voice-timing').textContent = timingLine(t.stages); $('voice-timing').hidden = false;
    try {
      await request('/api/companion/timing', {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({mode: t.mode, voice: $('voice').value, streamed: Boolean(t.streamed), stages: t.stages,
          ...(t.detector ? {detector: t.detector} : {})})});
    } catch (_) { /* Measurement must never break a turn. */ }
  }
  const drive = location.pathname === '/drive';
  const desktopRequested = new URLSearchParams(location.search).get('desktop') === '1';
  let desktopConnected = false;
  let desktopEpoch = 0;
  let desktopKeyLabel = 'F8';
  let desktopShareEnabled = false;
  let dictationSession = null;
  const requestedWorkspace = new URLSearchParams(location.search).get('workspace');
  const workspace = ['board', 'assembly'].includes(requestedWorkspace) ? requestedWorkspace : null;
  const studySession = workspace === 'assembly' ? new URLSearchParams(location.search).get('study_session') : null;
  let pendingRemote = null;
  try { pendingRemote = drive ? JSON.parse(localStorage.getItem('apex_remote_pending')) : null; } catch (_) {}
  const savePending = value => {
    pendingRemote = value;
    if (value) localStorage.setItem('apex_remote_pending', JSON.stringify(value));
    else localStorage.removeItem('apex_remote_pending');
    $('recover').hidden = !value;
  };
  let threadId = Number(localStorage.getItem('apex_companion_thread')) || null;
  let active = null, shareStream = null, recorder = null, micStream = null;
  let speechEpoch = 0, audio = null, audioUrl = null;
  let speechDraining = false, endPlayback = null;
  let recordingTimer = null, pip = null, recordingEpoch = 0;
  let speechBusy = false, hands = null, handsRequest = null, resumeTimer = null;
  let lastInteraction = Date.now(), lastCheck = Date.now();
  let streamOk = null;
  let audioCtx = null;
  // One synthesis at a time on the GPU: the next section's request waits for
  // the previous stream to be fully RECEIVED (not played), so it is generated
  // while the previous one plays — never alongside it.
  let gpuFree = Promise.resolve();
  // Longest section sent to a streaming voice: long enough that a reply is a
  // few sections, not one per sentence; well under the server's 4000.
  const STREAM_SECTION_CHARS = 1500;
  function merge(parts, limit) {
    const out = [];
    for (const p of parts) {
      if (out.length && out.at(-1).length + 1 + p.length <= limit) out[out.length - 1] += ' ' + p;
      else out.push(p);
    }
    return out;
  }
  // Streams opened but not yet played to the end. Stop closes them all: an
  // abandoned stream would otherwise never be marked received, and the next
  // reply would wait on `gpuFree` forever.
  const openStreams = new Set();
  function closeStreams() {
    for (const h of openStreams) { h.reader.cancel().catch(() => {}); h.received(); }
    openStreams.clear();
  }
  function resumeHands() {
    clearTimeout(resumeTimer);
    resumeTimer=setTimeout(() => {
      if (hands?.enabled && !active && !recorder && !pendingRemote && !speechBusy && !speechDraining && !audio) hands.resume();
      controls();
    }, 400);
  }
  function disableHands() {
    clearTimeout(resumeTimer); handsRequest?.abort(); handsRequest=null;
    hands?.stop(); $('hands-free').checked=false;
    $('mic-note').textContent='Tap to record, tap to send'; controls();
    // Voice mode IS hands-free: whatever turned listening off — Stop, Esc, an
    // error, the page closing — also ends the talk-only view.
    leaveVoiceMode();
    if (root.dataset.task === 'dictate') {
      delete root.dataset.task; delete root.dataset.view; $('voice-exit').hidden=true;
      if (dictationSession) $('spoken').checked=dictationSession.spoken;
      dictationSession=null;
    }
    controls();
  }
  // --- Inside the board (/board's partner panel) ----------------------------
  // The board turns voice on and off, and hushes her on a swipe down, by
  // message; this page says when it is ready and when voice changes. Only
  // its own parent, on the same origin, is listened to.
  const embedded = window.parent !== window;
  function toParent(msg) { if (embedded) window.parent.postMessage(msg, location.origin); }
  let designReference = null;
  function stageDesignReference(image) {
    if (image !== null && (typeof image !== 'string' || image.length > 2000000 || !image.startsWith('/9j/') || !/^[A-Za-z0-9+/]+={0,2}$/.test(image))) return;
    designReference = image ? {image} : null;
    document.getElementById('design-reference-note')?.remove();
    if (!image) return;
    const note = document.createElement('div'), thumb = document.createElement('img'), label = document.createElement('span'), remove = document.createElement('button');
    note.id = 'design-reference-note'; note.className = 'design-reference-note';
    thumb.src = 'data:image/jpeg;base64,' + image; thumb.alt = 'Design reference for your next question';
    label.textContent = 'Reference ready · include measured dimensions in your question.';
    remove.type = 'button'; remove.textContent = 'Remove'; remove.onclick = () => stageDesignReference(null);
    note.append(thumb, label, remove); $('composer').before(note);
  }
  window.addEventListener('message', event => {
    if (event.origin !== location.origin || event.source !== window.parent) return;
    const m = event.data || {};
    if (m.apex === 'voice') {
      if (m.on) entering = enterVoiceMode().catch(exc => { leaveVoiceMode(); error(exc.message); });
      else if (voiceMode) stop();
    } else if (m.apex === 'design-open' && workspace === 'board') {
      $('message').focus();
      $('status').textContent = 'Describe your design and its measurements. The selected component is included.';
    } else if (m.apex === 'design-reference' && workspace === 'board') {
      stageDesignReference(m.image);
    } else if (m.apex === 'ask') {
      askAbout(m);
    } else if (m.apex === 'study-ask' && workspace === 'assembly') {
      const question = 'Explain the selected component in detail: its function, connections, and what this illustration simplifies. If none is selected, give me an overview.';
      $('message').value = question; send(question, false);
    } else if (m.apex === 'hush') {
      // Stop talking, keep listening: a turn still being written is cut too.
      if (active) { active.stopped = true; request(`/api/companion/cancel/${active.id}`, {method: 'POST'}).catch(() => {}); }
      stopSpeech();
    }
  });
  // The preview only needs the local composer. Voice and chat still wait for
  // the authenticated boot before the board sends their commands.
  if (workspace === 'board') toParent({apex: 'reference-ready'});
  // Tap to ask: the board says which object was tapped. The server already
  // knows it as "this" (the tap marks it pointed and selected), so the
  // question names it only so the transcript reads as what happened.
  let entering = null;
  async function askAbout(m) {
    if (entering) await entering;          // voice was just turned on for this tap
    const title = String(m.title || 'this').replace(/["\n\r]/g, ' ').slice(0, 80);
    stopSpeech();
    const busy = () => active || recorder || speechBusy || speechDraining;
    for (let i = 0; i < 600 && busy(); i++) await new Promise(r => setTimeout(r, 100));
    if (busy()) { error('Celine was busy — tap it again.'); return; }
    await send(`Tell me about this — the "${title}" I just tapped on the board. Keep it short.`,
      false, null, Boolean(hands?.enabled));
  }
  // --- Voice mode: talk only, with Celine -----------------------------------
  // The same companion with the chat hidden: a big orb, the last exchange as
  // captions, hands-free listening and Celine's voice. Nothing about the turn
  // itself changes, so it has Celine's persona, memory and look-now as-is.
  let voiceMode = null;          // the settings to put back on the way out
  let voiceFallback = '';        // said once when Celine's own voice is not available
  let serverStatus = null;
  async function enterVoiceMode() {
    if (voiceMode) return;
    error();
    voiceMode = {voice: $('voice').value, profile: $('voicebox-profile').value, spoken: $('spoken').checked};
    root.dataset.view = 'voice'; $('voice-mode').setAttribute('aria-pressed', 'true'); $('voice-exit').hidden = false;
    toParent({apex: 'voice-state', on: true});
    $('voice').value = 'voicebox';
    await loadVoiceboxProfiles();
    probeStreaming();
    const celine = [...$('voicebox-profile').options].find(o => [o.value, o.text].some(v => v.trim().toLowerCase() === 'celine'));
    if (celine) $('voicebox-profile').value = celine.value;
    if (!voiceMode) return;                        // left while the profiles loaded
    if (!$('voice-note').hidden) {
      // No Celine server here (a cloud Apex has no GPU voice): talk in the cloud
      // voice, or the device's own, rather than not at all.
      const fallback = desktopConnected && window.speechSynthesis ? 'browser'
        : serverStatus?.voices?.openai ? 'openai' : window.speechSynthesis ? 'browser' : null;
      if (!fallback) { const why = $('voice-note').textContent; leaveVoiceMode(); error(why); return; }
      $('voice').value = fallback; $('voice-note').hidden = true;
      voiceFallback = fallback === 'openai' ? "Celine's voice isn't on this Apex, so I'm using the cloud voice."
        : desktopConnected ? "Local Celine voice isn't ready yet, so I'm using this device's voice."
        : "Celine's voice isn't on this Apex, so I'm using this device's voice.";
    } else voiceFallback = '';
    $('spoken').checked = true;
    $('hands-free').checked = true;
    await $('hands-free').onchange();
    // Refused (a turn still running) or no microphone: the reason is already
    // on screen, and a talk-only view that cannot hear must not stay open.
    if (!$('hands-free').checked) leaveVoiceMode();
    else if (voiceFallback) $('status').textContent = voiceFallback + ' Go ahead.';
  }
  function leaveVoiceMode() {
    if (!voiceMode) return;
    document.getElementById('orb-start')?.removeAttribute('hidden');   // the car's orb screen: tap to start again
    const was = voiceMode; voiceMode = null;
    endLive();
    delete root.dataset.view; $('voice-mode').setAttribute('aria-pressed', 'false'); $('voice-exit').hidden = true;
    toParent({apex: 'voice-state', on: false});
    $('voice').value = was.voice; $('voicebox-profile').value = was.profile; $('spoken').checked = was.spoken;
    loadVoiceboxProfiles(); probeStreaming();
  }
  async function transcribeBlob(blob, signal) {
    const response=await request('/api/companion/transcribe?engine='+$('stt-engine').value,
      {method:'POST', body:blob, signal, headers:{'Content-Type':blob.type || 'audio/webm'}});
    const text = (await response.json()).text || '';
    mark('stt_done'); serverTiming(response, 'stt', 'stt_server');
    return text;
  }
  const token = () => localStorage.getItem('apex_token') || '';
  const headers = () => token() ? {Authorization: `Bearer ${token()}`} : {};
  function error(text = '') { $('error').textContent = text; $('error').hidden = !text; }
  function state(name, text) { root.className = name; $('status').textContent = text; }
  function controls() {
    const busy = speechBusy || speechDraining || Boolean(active) || Boolean(recorder) || Boolean(pendingRemote) || Boolean(hands?.busy);
    $('send').disabled = busy;
    $('new').disabled = busy;
    $('mode').disabled = busy;
    $('mic').disabled = speechBusy || speechDraining || Boolean(active) || Boolean(pendingRemote) || Boolean(hands?.enabled);
    $('review').disabled = busy || !shareStream;
    $('stop').disabled = !(busy || audio || speechBusy || hands?.enabled || $('check-in').checked || root.classList.contains('speaking'));
    $('recover').disabled = Boolean(active);
    $('jobs').disabled = Boolean(active) || Boolean(pendingRemote);
    $('voice-mode').disabled = Boolean(dictationSession);
  }
  async function request(path, opts = {}) {
    const response = await fetch(path, {...opts, headers: {...headers(), ...opts.headers}});
    if (response.status === 401) {
      // Marked, not recognised by its wording: callers that must tell "sign
      // in" from any other failure check `auth`, and a dialog that cannot
      // open must not turn this into some other error.
      const exc = new Error('Enter your Apex dashboard token to continue.'); exc.auth = true; exc.status = 401;
      try { if (pip) pip.close(); if (!$('login').open) $('login').showModal(); } catch (_) {}
      throw exc;
    }
    if (!response.ok) {
      let detail = `Request failed (${response.status}).`;
      try { const data = await response.json(); detail = data.detail || data.error || detail; } catch (_) {}
      const exc = new Error(detail); exc.status = response.status;   // the server answered: not a lost connection
      throw exc;
    }
    return response;
  }
  // In Celine's voice the replies are hers (agent/celine.py), so they are
  // labelled hers — when the profile picked says so; the default profile may
  // be Celine too, but only the server knows that.
  function speaker() {
    const o = $('voicebox-profile').selectedOptions?.[0];
    return $('voice').value === 'voicebox' && o && [o.value, o.text].some(v => v.trim().toLowerCase() === 'celine') ? 'CELINE' : 'APEX';
  }
  function bubble(role, text) {
    $('welcome').remove();
    const wrapper = document.createElement('article'); wrapper.className = `message ${role}`;
    const label = document.createElement('div'); label.className = 'role'; label.textContent = role === 'user' ? 'YOU' : speaker();
    const content = document.createElement('div'); content.className = 'text'; content.textContent = text;
    wrapper.append(label, content); $('messages').append(wrapper); scroll();
    return {wrapper, content};
  }
  function scroll() { $('messages').scrollTop = $('messages').scrollHeight; }
  function stopSpeech() {
    speechEpoch++; speechBusy=false;
    live?.q.cancel();
    closeStreams();
    // Let an in-flight local generation finish; aborting HTTP does not stop GPU work.
    endPlayback?.(); endPlayback = null;
    window.speechSynthesis?.cancel();
    if (audio) { audio.pause(); audio = null; }
    if (audioUrl) { URL.revokeObjectURL(audioUrl); audioUrl = null; }
    if (!active && !recorder) state('', speechDraining ? 'Stopping audio · finishing the current voice section…' : 'Ready when you are.');
    resumeHands(); controls();
  }
  async function loadVoiceboxProfiles() {
    try {
      const data = await (await request('/api/voicebox/profiles')).json();
      const select = $('voicebox-profile');
      const chosen = localStorage.getItem('apex.voicebox.profile') || '';
      select.replaceChildren(new Option('Apex default voice', ''));
      for (const p of data.profiles) select.add(new Option(p.name, p.id));
      if ([...select.options].some(o => o.value === chosen)) select.value = chosen;
      $('voice-note').hidden = true;
    } catch (exc) {
      // No banner on purpose: Voicebox may simply not be open yet, and an
      // error banner on every page load would train the user to ignore the
      // banner. The list is refreshed from boot() once a token exists, and
      // again whenever the Voice dropdown changes.
      //
      // But not silent either. With no voice server the picker shows only
      // "Apex default voice", nothing speaks, and nothing said why — Celine
      // simply looked like she did not exist. A quiet note says what to start.
      // Not before login: a 401 is "sign in", not "start a server".
      const signIn = exc?.auth === true;
      $('voice-note').textContent = 'Voice server not reachable. For Celine, close Apex and start '
        + 'Start-Apex-Celine.cmd (or open the Voicebox app), then reload this page.';
      $('voice-note').hidden = signIn || $('voice').value !== 'voicebox';
    }
  }
  $('voicebox-profile').addEventListener('change', () => localStorage.setItem('apex.voicebox.profile', $('voicebox-profile').value));
  $('speech-detector').value = localStorage.getItem('apex.speech.detector') === 'loudness' ? 'loudness' : 'model';
  $('speech-detector').addEventListener('change', () => localStorage.setItem('apex.speech.detector', $('speech-detector').value));
  $('stream-speech').checked = localStorage.getItem('apex.speech.stream') !== '0';
  $('stream-speech').addEventListener('change', () => localStorage.setItem('apex.speech.stream', $('stream-speech').checked ? '1' : '0'));
  $('first-phrase').checked = localStorage.getItem('apex.speech.firstPhrase') !== '0';
  $('first-phrase').addEventListener('change', () => localStorage.setItem('apex.speech.firstPhrase', $('first-phrase').checked ? '1' : '0'));
  $('voice').addEventListener('change', loadVoiceboxProfiles);
  async function probeStreaming() {
    try {
      const data = await (await request('/api/speak/stream')).json();
      streamOk = data.streaming === true ? true : false;
    } catch (_) { streamOk = null; }      // unknown: the first reply finds out
  }
  $('voice').addEventListener('change', probeStreaming);
  // Fired here for the tokenless-localhost case, and again from boot() after a
  // token is accepted. Without the second call the very first load of a
  // token-protected dashboard fetches this list BEFORE the login dialog is
  // answered, takes a 401, and never retries — so the Qwen profile dropdown
  // shows only 'Apex default' and a user's own cloned voice is invisible until
  // they happen to reload. The old comment said "retry when voice changes",
  // but Voicebox is already the DEFAULT voice, so that change never happens.
  loadVoiceboxProfiles();
  // One voice, two ways to feed it: `speak` with a finished reply, and
  // `startLiveSpeech` with one still being written. Same synthesis, same
  // playback, same timing marks — so the before/after comparison measures the
  // feeding, not two different players.
  // --- Streamed voice (scripts/qwen_fast_server.py) --------------------------
  // /api/speak returns a section only once it is fully generated; with the
  // fast Celine server, /api/speak/stream returns raw PCM as it is made, and
  // this plays it the same way: each piece scheduled right after the last.
  // `null` until tried; `false` once the voice server has said it cannot
  // stream (404), after which this page uses /api/speak for the session.
  // At Celine's own sample rate (24 kHz), not the device's (usually 48 kHz).
  // Otherwise every small piece is resampled on its own, and each seam
  // between two independently resampled pieces can click — the crackle
  // heard on the laptop. One context at the source rate is resampled once,
  // continuously, on its way to the speakers.
  function audioContext(rate) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    if (audioCtx && audioCtx.sampleRate !== rate) { audioCtx.close?.(); audioCtx = null; }
    if (!audioCtx) {
      try { audioCtx = new Ctor({sampleRate: rate}); }
      catch (_) { audioCtx = new Ctor(); }       // a browser that cannot: resampled, still plays
    }
    return audioCtx;
  }
  // --- Voice level, for the character's mouth (avatar.js) -------------------
  // Read from the audio actually playing. Celine's streamed PCM passes
  // through an analyser on its own audio context. A recorded clip plays
  // untouched; its loudness comes from a copy decoded beside it. The device
  // voice exposes no audio, so its word boundaries pulse the mouth instead.
  const voiceMeter = {
    clip: null, envelope: null, pulse: 0, samples: null,
    output(ctx) {
      if (typeof ctx.createAnalyser !== 'function') return ctx.destination;
      if (!ctx.apexMeter) {
        const meter = ctx.createAnalyser(); meter.fftSize = 1024;
        meter.connect(ctx.destination); ctx.apexMeter = meter;
      }
      return ctx.apexMeter;
    },
    async track(clip, blob) {
      this.clip = clip; this.envelope = null;
      try {
        const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        if (!Offline || !blob?.arrayBuffer) return;
        const decoded = await new Offline(1, 1, 22050).decodeAudioData(await blob.arrayBuffer());
        const data = decoded.getChannelData(0), step = Math.max(1, Math.round(decoded.sampleRate * 0.02)), env = [];
        for (let i = 0; i < data.length; i += step) {
          let sum = 0; const end = Math.min(data.length, i + step);
          for (let k = i; k < end; k++) sum += data[k] * data[k];
          env.push(Math.sqrt(sum / (end - i)));
        }
        if (this.clip === clip) this.envelope = env;
      } catch (_) { /* the mouth falls back to a plain flap */ }
    },
    level() {
      if (!root.classList.contains('speaking')) return 0;
      const meter = audioCtx && audioCtx.apexMeter;
      if (meter && typeof meter.getFloatTimeDomainData === 'function') {
        if (!this.samples || this.samples.length !== meter.fftSize) this.samples = new Float32Array(meter.fftSize);
        meter.getFloatTimeDomainData(this.samples);
        let sum = 0; for (const v of this.samples) sum += v * v;
        const rms = Math.sqrt(sum / this.samples.length);
        if (rms > 0.002) return Math.min(1, rms * 5);
      }
      if (this.clip && !this.clip.paused) {
        if (this.envelope) return Math.min(1, (this.envelope[Math.floor(this.clip.currentTime / 0.02)] || 0) * 5);
        return 0.3 + 0.25 * Math.sin(performance.now() / 70);
      }
      if (window.speechSynthesis?.speaking) return 0.15 + 0.65 * Math.exp(-(performance.now() - this.pulse) / 140);
      return 0;
    },
  };
  window.ApexVoice = {level: () => voiceMeter.level()};
  // --- How Apex appears: the orb, or its character (avatar.js) --------------
  // A model of your own at /static/avatars/apex.glb replaces the built-in suit.
  const CUSTOM_MODEL = '/static/avatars/apex.glb';
  let customModel = null;
  function findCustomModel() {
    customModel = customModel || fetch(CUSTOM_MODEL, {method: 'HEAD'}).then(r => r.ok ? CUSTOM_MODEL : null).catch(() => null);
    return customModel;
  }
  let avatar = null, lookPending = false, videoAvatar = null, videoPending = false, liveAvatar = null, livePending = false;
  // The live photoreal face (live-avatar.js, Simli). Simli bills while a
  // session is open, so the face hangs up after a quiet spell or when the page
  // is hidden, keeps its last frame, and reconnects as soon as you start typing
  // or talking: usually connected again before the reply is ready.
  let parkTimer = null;
  const parkAfter = () => Number(window.ApexLiveParkMs) || 90000;
  function liveBusy() { clearTimeout(parkTimer); }
  function liveIdle() { clearTimeout(parkTimer); parkTimer = setTimeout(() => liveAvatar?.park(), parkAfter()); }
  function liveWarm() { if (!liveAvatar) return; clearTimeout(parkTimer); if (!liveAvatar.ready) liveAvatar.ensure().catch(exc => liveNote(exc.message)); }
  function liveNote(reason) { $('presence-look').title = reason; }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && liveAvatar && !root.classList.contains('speaking')) { clearTimeout(parkTimer); liveAvatar.park(); }
  });
  $('message').addEventListener('input', liveWarm);
  function liveOff(reason) {
    $('presence-look').value = 'orb'; delete root.dataset.look;
    $('presence-look').title = reason;
    $('presence-look').querySelector('option[value=live]').textContent = 'Live face (not available)';
  }
  async function startLiveAvatar() {
    if (liveAvatar || livePending || !window.ApexLiveAvatar) return;
    livePending = true;
    const candidate = new window.ApexLiveAvatar($('avatar'), request);
    try {
      await candidate.start();
      if ($('presence-look').value !== 'live') { candidate.dispose(); return; }
      liveAvatar = candidate; root.dataset.look = 'live'; $('presence-look').title = '';
      liveIdle();
      candidate.onLost = reason => {
        if (liveAvatar !== candidate) return;
        clearTimeout(parkTimer); candidate.dispose(); liveAvatar = null; liveOff(reason);    // speech goes back to plain audio
      };
    } catch (exc) { candidate.dispose(); liveOff(exc.message); }
    finally { livePending = false; }
  }
  // The photoreal video avatar (video-avatar.js, scripts/avatar_server.py).
  async function startVideoAvatar() {
    if (videoAvatar || videoPending || !window.ApexVideoAvatar) return;
    videoPending = true;
    const candidate = new window.ApexVideoAvatar($('avatar'), request);
    try {
      await candidate.start();
      if ($('presence-look').value !== 'video') { candidate.dispose(); return; }
      videoAvatar = candidate; root.dataset.look = 'video';
      $('presence-look').title = '';
    } catch (exc) {
      candidate.dispose();
      // Said on the setting itself (a banner would be cleared by the next status update).
      $('presence-look').value = 'orb'; delete root.dataset.look;
      $('presence-look').title = exc.message;
      const option = $('presence-look').querySelector('option[value=video]');
      option.textContent = 'Video (avatar server off)';
    } finally { videoPending = false; }
  }
  async function applyLook() {
    const look = $('presence-look').value;
    if (look !== 'video' && videoAvatar) { videoAvatar.dispose(); videoAvatar = null; }
    if (look !== 'live' && liveAvatar) { liveAvatar.dispose(); liveAvatar = null; }
    if (look !== 'character' && avatar) { avatar.dispose(); avatar = null; }
    if (look === 'orb') { delete root.dataset.look; return; }
    if (look === 'video') { startVideoAvatar(); return; }
    if (look === 'live') { startLiveAvatar(); return; }
    if (avatar || lookPending) return;
    if (!window.ApexAvatarCharacter) { window.addEventListener('apex-avatar-ready', applyLook, {once: true}); return; }
    lookPending = true;
    const model = await findCustomModel();
    lookPending = false;
    if ($('presence-look').value !== 'character' || avatar) return;
    avatar = window.ApexAvatarCharacter.create($('avatar'), {level: () => voiceMeter.level(), model,
      state: () => ['speaking', 'thinking', 'listening'].find(name => root.classList.contains(name)) || ''});
    if (avatar) { root.dataset.look = 'character'; return; }
    // Said on the setting itself: a banner would be cleared by the next status update.
    $('presence-look').value = 'orb';
    const option = $('presence-look').querySelector('option[value=character]');
    option.disabled = true; option.textContent = 'Character (needs WebGL)';
    $('presence-look').title = 'This device cannot draw Apex\'s character (no WebGL), so the orb stays.';
  }
  $('presence-look').value = ['character', 'video', 'live'].includes(localStorage.getItem('apex.presence.look')) ? localStorage.getItem('apex.presence.look') : 'orb';
  $('presence-look').addEventListener('change', () => { localStorage.setItem('apex.presence.look', $('presence-look').value); applyLook(); });
  applyLook();
  async function openStream(section, engine, profile) {
    let response;
    // 409: the GPU is still finishing a section that was stopped — stopping
    // the request does not stop the GPU. Wait for it rather than fail.
    for (let tries = 0; ; tries++) {
      response = await fetch('/api/speak/stream', {method: 'POST',
        headers: {...headers(), 'Content-Type': 'application/json'},
        body: JSON.stringify({text: section, engine, profile})});
      if (response.status !== 409 || tries >= 100) break;
      await new Promise(r => setTimeout(r, 300));
    }
    if (response.status === 404) { streamOk = false; return null; }
    if (!response.ok || !response.body) {
      // 401 and every other failure go through request(), which already
      // knows how to ask for the token and word the error.
      await request('/api/speak/stream', {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({text: section, engine, profile})});
      throw new Error('The voice stream failed to start.');
    }
    streamOk = true;
    const rate = Number(response.headers.get('X-Sample-Rate')) || 24000;
    let resolveDone;
    const done = new Promise(r => { resolveDone = r; });
    const handle = {kind: 'pcm', rate, reader: response.body.getReader(), done,
      received() { openStreams.delete(handle); resolveDone(); }};
    openStreams.add(handle);
    return handle;
  }
  function playPcm(handle, epoch) {
    return new Promise((resolve, reject) => {
      const ctx = audioContext(handle.rate);
      if (!ctx) { handle.received(); reject(new Error('This browser cannot play streamed audio.')); return; }
      const sources = [];
      // Scheduled in whole sample frames when the context runs at the source
      // rate, so consecutive pieces meet exactly — no float drift at seams.
      let nextFrame = 0, carry = null, stopped = false, first = true, pending = [], pendingLen = 0;
      const exact = ctx.sampleRate === handle.rate;
      // Network pieces are glued into blocks of at least this many samples
      // (0.1 s) before playing: fewer seams. The first block goes as soon as
      // it arrives — that one is the wait the listener hears.
      const MIN_BLOCK = Math.round(handle.rate * 0.1);
      // A little lead before the first piece absorbs small delivery jitter:
      // the voice is generated only slightly faster than it plays.
      const LEAD = 0.12;
      const stop = () => {
        stopped = true;
        for (const src of sources) { try { src.stop(); } catch (_) {} }
        handle.reader.cancel().catch(() => {});
        handle.received();
        if (audio === pseudo) { audio = null; endPlayback = null; }
        resolve();
      };
      const pseudo = {pause: stop};
      audio = pseudo; endPlayback = stop;
      const emit = () => {
        if (!pendingLen) return;
        const buffer = ctx.createBuffer(1, pendingLen, handle.rate);
        const channel = buffer.getChannelData(0);
        let o = 0;
        for (const pcm of pending) { for (let i = 0; i < pcm.length; i++) channel[o++] = pcm[i] / 32768; }
        pending = []; pendingLen = 0;
        const src = ctx.createBufferSource(); src.buffer = buffer; src.connect(voiceMeter.output(ctx));
        const rate = exact ? handle.rate : ctx.sampleRate;
        const earliest = Math.ceil((ctx.currentTime + (first ? LEAD : 0.01)) * rate);
        // Late (the voice fell behind): start now rather than in the past.
        if (nextFrame < earliest) nextFrame = earliest;
        const at = nextFrame / rate;
        src.start(at); sources.push(src);
        nextFrame += exact ? buffer.length : Math.round(buffer.duration * rate);
        if (first) {
          first = false;
          setTimeout(() => { if (!stopped) mark('first_sound'); }, Math.max(0, (at - ctx.currentTime) * 1000));
          state('speaking', 'Speaking · Stop ends playback'); controls();
        }
      };
      const schedule = bytes => {
        if (carry) { const joined = new Uint8Array(carry.length + bytes.length);
          joined.set(carry); joined.set(bytes, carry.length); bytes = joined; carry = null; }
        if (bytes.length % 2) { carry = bytes.slice(-1); bytes = bytes.slice(0, -1); }
        if (!bytes.length) return;
        // A copy: the reader may reuse the underlying buffer.
        const pcm = new Int16Array(bytes.slice().buffer);
        pending.push(pcm); pendingLen += pcm.length;
        if (first || pendingLen >= MIN_BLOCK) emit();
      };
      (async () => {
        try {
          if (ctx.state === 'suspended') await ctx.resume();
          if (ctx.state !== 'running') throw new Error('Your browser blocked audio. Allow sound for this site, then send a short message.');
          while (!stopped) {
            const {value, done} = await handle.reader.read();
            if (done) break;
            if (epoch !== speechEpoch) { stop(); return; }
            if (value && value.length) { if (first) mark('tts_ready'); schedule(value); }
          }
          handle.received();
          if (stopped) return;
          emit();                                   // whatever is left
          if (first) throw new Error('The voice server sent no audio.');
          const endsAt = nextFrame / (exact ? handle.rate : ctx.sampleRate);
          setTimeout(() => { if (!stopped) { stopped = true; if (audio === pseudo) { audio = null; endPlayback = null; } resolve(); } },
            Math.max(0, (endsAt - ctx.currentTime) * 1000));
        } catch (exc) {
          stopped = true; handle.received();
          if (audio === pseudo) { audio = null; endPlayback = null; }
          reject(exc);
        }
      })();
    });
  }
  function voiceFns(epoch) {
    const engine = $('voice').value, profile = $('voicebox-profile').value;
    const lipsync = Boolean(videoAvatar?.ready);       // the face needs each section whole, so no PCM streaming
    const generate = async section => {
      if (engine === 'voicebox' && streamOk !== false && !lipsync) {
        const previous = gpuFree;
        await previous;
        mark('tts_start');
        const handle = await openStream(section, engine, profile);
        if (handle) { gpuFree = handle.done; return handle; }
      }
      mark('tts_start');
      const response = await request('/api/speak', {method: 'POST',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text: section, engine, profile})});
      const blob = await response.blob();
      mark('tts_ready'); serverTiming(response, 'tts', 'tts_server');
      // Render the face now: this section's clip is made while the one before it plays.
      if (lipsync) { blob.clip = videoAvatar.render(blob); blob.clip.catch(() => {}); }
      return blob;
    };
    const live = () => Boolean(liveAvatar);           // connected, or parked and able to reconnect
    const play = blob => blob && blob.kind === 'pcm' ? (live() ? playLivePcm(blob) : playPcm(blob, epoch))
      : live() && blob ? playLive(blob) : blob && blob.clip ? playClip(blob) : playAudio(blob);
    // The live face (Simli): Apex's voice goes to the face instead of the
    // speakers, and comes back from it, in sync. Streamed voice goes in as it
    // arrives. If anything fails, the speech plays as plain audio instead.
    const playLive = async blob => {
      if (epoch !== speechEpoch) return;
      let pcm;
      try {
        const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        const decoded = await new Offline(1, 1, 16000).decodeAudioData(await blob.arrayBuffer());
        const f = decoded.getChannelData(0);
        pcm = new Int16Array(f.length);
        for (let i = 0; i < f.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(f[i] * 32767)));
      } catch (_) { return playAudio(blob); }
      if (epoch !== speechEpoch || !live()) return playAudio(blob);
      liveBusy();
      if (!liveAvatar.ready) {                        // parked: reconnect, or speak as plain audio this once
        try { await liveAvatar.ensure(); } catch (exc) { liveNote(exc.message); return playAudio(blob); }
        if (epoch !== speechEpoch || !liveAvatar?.ready) return playAudio(blob);
      }
      liveAvatar.say(pcm, 16000);
      endPlayback = () => liveAvatar?.interrupt(); audio = {pause: () => liveAvatar?.interrupt()};
      state('speaking', 'Speaking · Stop ends playback'); controls();
      await liveAvatar.finished(() => mark('first_sound'));
      liveIdle();
      if (audio && !audio.src) { audio = null; endPlayback = null; }
    };
    const playLivePcm = async handle => {
      liveBusy();
      if (!liveAvatar.ready) {
        try { await liveAvatar.ensure(); } catch (exc) { liveNote(exc.message); }
        if (!liveAvatar?.ready) return playPcm(handle, epoch);         // the voice still plays
      }
      const id = {}; let carry = null, first = true, stopped = false;
      const stop = () => { stopped = true; handle.reader.cancel().catch(() => {}); handle.received(); liveAvatar?.interrupt(); };
      endPlayback = stop; audio = {pause: stop};
      try {
        while (!stopped) {
          const {value, done} = await handle.reader.read();
          if (done) break;
          if (epoch !== speechEpoch) { stop(); return; }
          if (!value || !value.length) continue;
          let bytes = value;
          if (carry) { const joined = new Uint8Array(carry.length + bytes.length); joined.set(carry); joined.set(bytes, carry.length); bytes = joined; carry = null; }
          if (bytes.length % 2) { carry = bytes.slice(-1); bytes = bytes.slice(0, -1); }
          if (!bytes.length) continue;
          if (first) { first = false; mark('tts_ready'); state('speaking', 'Speaking · Stop ends playback'); controls(); }
          liveAvatar?.say(new Int16Array(bytes.slice().buffer), handle.rate, id);
        }
      } finally { handle.received(); liveAvatar?.endStream(id); }
      if (stopped) return;
      if (first) throw new Error('The voice server sent no audio.');
      await liveAvatar.finished(() => mark('first_sound'));
      liveIdle();
      if (audio && !audio.src) { audio = null; endPlayback = null; }
    };
    // The video avatar: the face saying the section, with its sound. If the
    // clip can't be made or played, the same section plays as plain audio.
    const playClip = async blob => {
      if (epoch !== speechEpoch) return;
      let clip;
      try { clip = await blob.clip; } catch (_) { return playAudio(blob); }
      if (epoch !== speechEpoch || !videoAvatar?.ready) return;
      endPlayback = () => videoAvatar?.stop();
      audio = {pause: () => videoAvatar?.stop()};
      state('speaking', 'Speaking · Stop ends playback'); controls();
      if (timing && clip.renderMs != null && !('avatar_server' in timing.stages)) timing.stages.avatar_server = clip.renderMs;
      try { await videoAvatar.play(clip, () => mark('first_sound')); }
      catch (_) { if (epoch === speechEpoch) return playAudio(blob); }
      finally { if (endPlayback && audio && !audio.src) { audio = null; endPlayback = null; } }
    };
    const playAudio = blob => new Promise((resolve, reject) => {
      if (epoch !== speechEpoch) { resolve(); return; }
      audioUrl = URL.createObjectURL(blob); audio = new Audio(audioUrl);
      voiceMeter.track(audio, blob);
      const current = audio, url = audioUrl;
      const done = exc => {
        current.onended = current.onerror = null;
        if (audio === current) { audio = null; audioUrl = null; endPlayback = null; }
        if (voiceMeter.clip === current) { voiceMeter.clip = null; voiceMeter.envelope = null; }
        URL.revokeObjectURL(url);
        if (exc) reject(exc); else resolve();
      };
      endPlayback = () => { current.pause(); done(); };
      current.onended = () => done();
      current.onplaying = () => mark('first_sound');
      current.onerror = () => done(new Error('Audio playback failed. Your reply remains on screen.'));
      state('speaking', 'Speaking · Stop ends playback'); controls();
      current.play().catch(exc => done(new Error(exc.name === 'NotAllowedError'
        ? 'Your browser blocked audio. Allow sound for this site, then send a short message.' : exc.message)));
    });
    return {generate, play};
  }
  function afterSpeech(epoch) {
    speechDraining = false;
    if (epoch === speechEpoch) stopSpeech();
    else { if (!active && !recorder) state('', 'Stopped. Ready for your next message.'); resumeHands(); controls(); }
  }
  // Whether this turn's reply can be spoken while it is written: a spoken,
  // synthesised voice, the setting on, and a turn the user asked for (a
  // proactive check-in may turn out to be NOTHING_TO_ADD, which must not be
  // half-said first).
  function canSpeakLive(automatic) {
    return !automatic && $('spoken').checked && $('stream-speech').checked
      && ['openai', 'voicebox'].includes($('voice').value);
  }
  let live = null;
  function startLiveSpeech() {
    hands?.pause(); speechBusy = true; speechDraining = true; controls();
    const epoch = speechEpoch;
    const {generate, play} = voiceFns(epoch);
    // Streaming Celine starts within about a second whatever the section's
    // length, and every section boundary costs a pause (one generation at a
    // time, a second to start each). So when streaming: no comma split, and
    // after the first sentence, everything written so far as one section.
    const streaming = streamOk === true && $('voice').value === 'voicebox' && !videoAvatar?.ready;
    live = {epoch, q: window.ApexSpeechQueue.live(generate, play,
      {firstPhrase: $('first-phrase').checked && !streaming, coalesce: streaming ? STREAM_SECTION_CHARS : 0,
       // Merge what has been written by the time the GPU is free, not by the
       // time the previous section was sent.
       beforeTake: streaming ? () => gpuFree : null})};
    return live;
  }
  async function finishLiveSpeech(handle) {
    try { await handle.q.done; }
    catch (exc) { if (handle.epoch === speechEpoch) error(exc.message); }
    finally { if (live === handle) live = null; afterSpeech(handle.epoch); }
  }
  async function speak(text) {
    stopSpeech();
    if (!$('spoken').checked || !text) { resumeHands(); return; }
    hands?.pause(); speechBusy=true;
    const epoch = speechEpoch;
    const finish = () => { if (epoch === speechEpoch) stopSpeech(); };
    try {
      if (['openai', 'voicebox'].includes($('voice').value)) {
        speechDraining = true;
        state('thinking', 'Preparing voice · the first section will play as soon as it is ready…'); controls();
        const {generate, play} = voiceFns(epoch);
        try {
          let sections = window.ApexSpeechQueue.chunks(text);
          if (streamOk === true && $('voice').value === 'voicebox' && !videoAvatar?.ready) sections = merge(sections, STREAM_SECTION_CHARS);
          await window.ApexSpeechQueue.run(sections, generate, play,
            () => epoch !== speechEpoch);
        } catch (exc) {
          if (epoch === speechEpoch) error(exc.message);
        } finally {
          afterSpeech(epoch);
        }
      } else {
        if (!window.speechSynthesis) throw new Error('Device speech is unavailable. Choose OpenAI voice or read the reply.');
        const utterance = new SpeechSynthesisUtterance(text); utterance.rate = 1.02;
        utterance.onend = finish;
        utterance.onstart = () => { voiceMeter.pulse = performance.now(); mark('first_sound'); };
        utterance.onboundary = () => { voiceMeter.pulse = performance.now(); };
        utterance.onerror = event => { if (!['interrupted', 'canceled'].includes(event.error)) error('Device voice could not play.'); finish(); };
        state('speaking', 'Speaking · tap Stop or Talk to interrupt'); controls();
        window.speechSynthesis.speak(utterance);
      }
    } catch (exc) {
      if (epoch === speechEpoch) { error(exc.message); finish(); }
    }
  }
  function stopShare() {
    shareStream?.getTracks().forEach(track => track.stop()); shareStream = null;
    $('preview').srcObject = null; $('preview-panel').hidden = true;
    $('share').textContent = 'Share screen'; $('share').setAttribute('aria-pressed', 'false');
    $('screen-status').textContent = 'Screen off · nothing attached';
    $('screen-status').parentElement.classList.remove('sharing');
    $('check-in').checked = false; controls();
  }
  $('share').onclick = async () => {
    if (shareStream) { stopShare(); return; }
    error();
    try {
      if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Screen sharing needs a supported desktop browser over HTTPS or localhost. Text and voice can still be used.');
      shareStream = await navigator.mediaDevices.getDisplayMedia({video: true, audio: false});
      shareStream.getVideoTracks()[0].addEventListener('ended', stopShare, {once: true});
      $('preview').srcObject = shareStream; await $('preview').play();
      $('preview-panel').hidden = false;
      $('share').textContent = 'Stop sharing'; $('share').setAttribute('aria-pressed', 'true');
      $('screen-status').textContent = 'Screen shared · snapshot with each message';
      $('screen-status').parentElement.classList.add('sharing'); controls();
    } catch (exc) { stopShare(); error(exc.message); }
  };
  function snapshot() {
    if (!shareStream) return null;
    const video = $('preview');
    if (!video.videoWidth || shareStream.getVideoTracks()[0].readyState !== 'live') throw new Error('The shared screen is not ready. Try again or stop sharing.');
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1440 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale)); canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', .72);
  }
  async function refreshJobs() {
    const data = await (await request('/api/companion/jobs')).json();
    $('jobs').replaceChildren(new Option('Choose a task…', ''));
    for (const job of data.jobs) $('jobs').append(new Option(`${job.status} · ${job.message.slice(0, 70)}`, job.id));
  }
  // The car's turn is a durable job on the PC (it survives a dropped
  // connection). Its text is polled and fed to the voice as it grows, so she
  // starts speaking at the first sentence, not after the whole reply; a
  // dropped connection is ridden out (car_link.js) instead of failing the turn.
  async function remoteEvents(turn, body, event) {
    const link = window.ApexCarLink;
    const onState = s => {
      if (s === 'reconnecting') {
        const text = 'Connection dropped · reconnecting… your task keeps running on the PC';
        showLink({state: 'reconnecting', text}); state('thinking', text);     // voice mode shows state(), not the panel
      } else { checkLink(); state('thinking', 'Reconnected · picking up where it was'); }
    };
    const patient = fetchOnce => link.patient(fetchOnce, {onState});
    let job = body.existing
      ? await patient(async () => (await request(`/api/companion/jobs/${turn.id}`)).json())
      // Safe to retry: the server answers a repeated turn id with the same job.
      : await patient(async () => (await request('/api/companion/jobs', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})).json());
    event({type: 'start', thread_id: job.thread_id});
    savePending({turn_id: turn.id, existing: true, message: body.message || 'Reconnected task'});
    let seen = 0, said = '';
    while (true) {
      job = await patient(async () => (await request(`/api/companion/jobs/${turn.id}`)).json());
      for (const evidence of (job.evidence || []).slice(seen)) event(evidence);
      seen = (job.evidence || []).length;
      const {delta, reset} = link.textDelta(said, job.text || '');
      if (delta) event({type: 'token', text: delta});
      said = job.text || '';
      if (!said) event({type: 'progress', text: 'Working on your Apex host…'});
      else if (reset) event({type: 'progress', text: said});
      if (job.status !== 'running') {
        event({type: 'done', text: [job.text, job.error].filter(Boolean).join('\n\n') || 'Task ended without a reply.', interrupted: job.status !== 'done'});
        savePending(null); refreshJobs().catch(() => {}); return;
      }
      await new Promise(resolve => setTimeout(resolve, 400));
    }
  }
  // --- The car's link to the PC: shown, so "nothing happens" is never a mystery.
  function showLink(view) {
    // Made after load, so not in the element map `$` reads from.
    const el = document.getElementById('car-link'); if (!el || !view) return;
    el.dataset.state = view.state; el.textContent = view.text;
  }
  let linkTimer = null;
  async function checkLink() {
    if (!drive) return;
    clearTimeout(linkTimer);
    const started = performance.now();
    let result;
    try {
      const r = await fetch('/api/companion/jobs', {headers: headers(), cache: 'no-store'});
      result = {ok: r.ok, status: r.ok ? 0 : r.status, ms: performance.now() - started};
    } catch (_) { result = {ok: false, status: 0, deviceOffline: navigator.onLine === false}; }
    showLink(window.ApexCarLink.describe(result));
    linkTimer = setTimeout(checkLink, result.ok ? 15000 : 5000);
  }
  // `look`: a hotkey / "Hey Celly" request (agent/look_now.py) — the server
  // attaches the screen it captured; no browser share is sent with it.
  async function send(text, automatic = false, recovery = null, fromHands = false, look = null) {
    if (!automatic) liveWarm();          // the live face reconnects while the reply is being written
    if (speechBusy || speechDraining || active || recorder || (hands?.busy && !fromHands) || (pendingRemote && !recovery) || !text.trim()) { timing = null; return; }
    // Only the send that a transcript triggered is a voice turn; a typed
    // message or a proactive check-in must not inherit a stale clock.
    if (timing?.awaitingSend && !automatic && !recovery) timing.awaitingSend = false; else timing = null;
    hands?.pause();
    if (!automatic) lastInteraction=Date.now();
    stopSpeech(); error();
    const reference = !automatic && !recovery ? designReference : null;
    const requestText = reference ? text + '\n\n[The owner attached an object reference photo. Use it for appearance, not as a dimensional 3D scan. Ask for missing physical measurements; do not invent scale, machining readiness or completed machine actions.]' : text;
    let image = reference?.image || null;
    // A live screen turn's picture is taken by the server as the words
    // arrive; the browser sends none of its own.
    const liveTurn = Boolean(liveScreen || desktopShareEnabled) && !reference && !look && !automatic && !recovery;
    if (!reference && !look && !liveTurn) { try { image = snapshot(); } catch (exc) { error(exc.message); return; } }
    const turn = {id: recovery?.turn_id || crypto.randomUUID(), stopped: false, done: false, text: '', automatic};
    active = turn; controls(); state('thinking', automatic ? 'Checking in on your screen…' : 'Thinking with you…');
    if (!automatic && !recovery) { bubble('user', text); $('message').value = ''; }
    const output = bubble('agent', automatic ? 'Checking your shared screen…' : 'Thinking…');
    // Speak as it writes: sections go to the voice as soon as a sentence is
    // complete, instead of after the whole reply (tool calls included).
    const speaking = canSpeakLive(automatic) ? startLiveSpeech() : null;
    if (timing) timing.streamed = Boolean(speaking);
    let streamed = '';
    function event(item) {
      if (item.type === 'start') {
        threadId = item.thread_id; localStorage.setItem('apex_companion_thread', String(threadId));
        if (turn.stopped) request(`/api/companion/cancel/${turn.id}`, {method: 'POST'}).catch(exc => error(exc.message));
      } else if (item.type === 'progress') {
        turn.text = item.text; output.content.textContent = item.text;
      } else if (item.type === 'token' && !turn.stopped) {
        mark('first_token');
        turn.text += item.text; if (!automatic) output.content.textContent = turn.text;
        streamed += item.text; speaking?.q.push(item.text);
      } else if (item.type === 'tool') {
        let detail = document.createElement('details');
        let summary = document.createElement('summary');
        summary.textContent = `${item.phase === 'start' ? 'Running' : 'Result'} · ${item.name}`;
        detail.append(summary);
        if (item.result) { let result = document.createElement('pre'); result.textContent = item.result; detail.append(result); }
        output.wrapper.append(detail);
      } else if (item.type === 'done') {
        mark('reply_done');
        turn.done = true; turn.stopped = turn.stopped || item.interrupted; turn.text = item.text;
        if (speaking) {
          // A reply that never streamed (an error, a fallback) is spoken whole;
          // one that did has already been fed, token by token.
          const final = (item.text || '').trim();
          if (turn.stopped) speaking.q.cancel();
          else speaking.q.end(final && !streamed.includes(final) ? final : '');
        }
        output.content.textContent = item.text;
        if (automatic && item.text.trim() === 'NOTHING_TO_ADD') output.wrapper.remove();
      } else if (item.type === 'error') { throw new Error(item.text); }
      scroll();
    }
    try {
      if (drive) {
        // The voice rides along: in Celine's voice, Apex answers as Celine, in the car too.
        const body = recovery || {message: text, thread_id: threadId, turn_id: turn.id, mode: $('mode').value,
          voice: $('voice').value, voice_profile: $('voicebox-profile').value};
        savePending(body);
        await remoteEvents(turn, body, event);
      } else {
      const response = await request('/api/companion/chat', {method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({message: requestText, thread_id: threadId, turn_id: turn.id,
          screen_image: image, mode: automatic ? 'discuss' : $('mode').value, workspace, study_session: studySession, proactive: automatic,
          ...(liveTurn ? {look_live: true} : {}),
          // Which voice will speak the reply: in Celine's voice, Apex answers as Celine.
          voice: $('voice').value, voice_profile: $('voicebox-profile').value,
          ...(look ? {look_id: look.seq} : {})})});
      const reader = response.body.getReader(), decoder = new TextDecoder(); let pending = '';
      try {
        while (true) {
          const {value, done} = await reader.read();
          pending += done ? decoder.decode() : decoder.decode(value, {stream: true});
          let newline;
          while ((newline = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
            if (line.trim()) event(JSON.parse(line));
          }
          if (done) break;
        }
      } finally { await reader.cancel(); reader.releaseLock(); }
      }
      if (!turn.done) throw new Error('Connection ended before Apex finished. Completed actions may still have taken effect.');
    } catch (exc) {
      output.content.textContent = (turn.text ? `${turn.text}\n\n` : '') + exc.message;
      error(drive ? `${exc.message} Reconnect to retrieve the task; do not submit it again as a new task.` : exc.message); turn.stopped = true;
      if (automatic) $('check-in').checked=false;
      if (hands?.enabled) disableHands();
      // Do not silently lose a message on a failed request.
      if (!automatic && !$('message').value) $('message').value = text;
    } finally {
      active = null;
      if (reference && turn.done && !turn.stopped && designReference === reference) stageDesignReference(null);
      if (speaking && !turn.stopped && live === speaking) {
        // Say which half you are waiting on. The reply is written; if no audio
        // is playing yet, the wait is the VOICE — "thinking" here read as the
        // brain being stuck, when it was the voice still generating.
        if (audio) state('speaking', 'Speaking · Stop ends playback');
        else state('thinking', 'Reply written · waiting for the voice to generate…');
        speaking.q.end();
      }
      else state('', pendingRemote ? 'Connection interrupted · task outcome not confirmed.' : turn.stopped ? 'Stopped. Ready for your next instruction.' : 'Ready when you are.');
      controls();
    }
    if (automatic && /^\[Safety\]/.test(turn.text)) $('check-in').checked=false;
    if (speaking) {
      if (turn.stopped) speaking.q.cancel();
      await finishLiveSpeech(speaking);
    } else if (!turn.stopped && turn.text.trim() !== 'NOTHING_TO_ADD') await speak(turn.text);
    else resumeHands();
    timingFinish();
  }
  // --- Talking over her (Pillar 1: "cut it off by talking, stops in 0.3 s") --
  let barged = null;             // {said}: the reply you talked over, to spot echo
  function interrupt(onset) {
    const last = [...$('messages').querySelectorAll('.message.agent .text')].at(-1);
    barged = {said: last?.textContent || ''};
    if (active) {
      active.stopped = true;
      request(`/api/companion/cancel/${active.id}`, {method: 'POST'}).catch(() => {});
    }
    stopSpeech();
    const ms = performance.now() - onset;
    $('voice-timing').textContent = `Interrupted: stopped ${(ms / 1000).toFixed(2)}s after you started talking`;
    $('voice-timing').hidden = false;
    state('listening', 'Listening · go ahead');
  }
  // Whether a transcript is mostly words she was saying: echo, not the user.
  function soundsLike(heard, said) {
    const words = t => (t.toLowerCase().match(/[a-z0-9']{3,}/g) || []);
    const h = words(heard), s = new Set(words(said));
    if (h.length < 3 || !s.size) return false;
    return h.filter(w => s.has(w)).length / h.length >= 0.7;
  }
  async function stop() {
    desktopEpoch++;
    desktopShareEnabled = false;
    disableHands(); $('check-in').checked=false;
    stopSpeech();
    if (recorder) { recordingEpoch++; if (recorder.state === 'recording') recorder.stop(); }
    if (active) {
      active.stopped = true; state('thinking', 'Stopping · an active tool may need to finish');
      try { await request(`/api/companion/cancel/${active.id}`, {method: 'POST'}); }
      catch (exc) { error(`Could not confirm the stop: ${exc.message}`); }
    } else if (pendingRemote) {
      try {
        const result = await (await request(`/api/companion/cancel/${pendingRemote.turn_id}`, {method: 'POST'})).json();
        error(result.cancel_requested ? 'Stop requested. Reconnect to retrieve the final result.' : 'No running task found. Reconnect to check whether it finished.');
      } catch (exc) { error(exc.message); }
    }
    if (desktopConnected) {
      try { await window.pywebview.api.hide(); } catch (exc) { error(exc.message); }
    }
  }
  $('stop').onclick = stop;
  $('voice-exit').onclick = stop;
  $('voice-mode').onclick = () => { if (voiceMode) stop(); else enterVoiceMode().catch(exc => { leaveVoiceMode(); error(exc.message); }); };
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && (voiceMode || desktopConnected) && !$('login').open) { event.preventDefault(); stop(); } });
  $('spoken').onchange = () => { if (!$('spoken').checked) stopSpeech(); };
  $('composer').onsubmit = event => { event.preventDefault(); send($('message').value); };
  $('message').onkeydown = event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); send($('message').value); } };
  $('review').onclick = () => send('Look at the screen I just shared. What matters here, and what would you recommend? Distinguish what you see from what you infer.');
  root.querySelectorAll('[data-prompt]').forEach(button => { button.onclick = () => send(button.dataset.prompt); });
  $('mode').onchange = () => { $('mode-hint').textContent = $('mode').value === 'work'
    ? 'Work: Apex can use action tools on the computer running Apex, with its existing safety gates. Describe the task you want it to perform.'
    : 'Discuss: look, research, and reason together. Action tools are disabled.'; };
  $('mic').onclick = async () => {
    liveWarm();
    if (recorder) { if (recorder.state === 'recording') recorder.stop(); return; }
    if (speechBusy || speechDraining || active || pendingRemote) return;
    stopSpeech(); error();
    const epoch = ++recordingEpoch;
    recorder = {state: 'requesting'}; controls();
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('Microphone recording is unavailable. Use HTTPS or localhost in a supported browser.');
      micStream = await navigator.mediaDevices.getUserMedia({audio: true});
      if (epoch !== recordingEpoch) { micStream.getTracks().forEach(track => track.stop()); recorder = null; controls(); return; }
      const chunks = []; const local = new MediaRecorder(micStream); recorder = local;
      local.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      local.onstop = async () => {
        // Tap mode: tapping "Send voice" IS the end of speech.
        if (epoch === recordingEpoch) timingStart('tap', performance.now());
        clearTimeout(recordingTimer); micStream?.getTracks().forEach(track => track.stop()); micStream = null;
        $('mic').setAttribute('aria-pressed', 'false'); $('mic').textContent = '● Talk';
        try {
          if (epoch !== recordingEpoch) return;
          state('thinking', 'Transcribing your message…');
          const transcript = {text: await transcribeBlob(new Blob(chunks, {type: local.mimeType || 'audio/webm'}))};
          if (epoch !== recordingEpoch) return;
          if (!transcript.text) { timing = null; throw new Error('No speech was detected. Try again.'); }
          recorder = null; $('message').value = transcript.text; await send(transcript.text);
        } catch (exc) { error(exc.message); }
        finally { recorder = null; if (!active && !root.classList.contains('speaking')) state('', 'Ready when you are.'); controls(); }
      };
      local.start(); recordingTimer = setTimeout(() => { if (local.state === 'recording') local.stop(); }, 60000);
      state('listening', 'Listening · tap Talk again to send'); $('mic').setAttribute('aria-pressed', 'true'); $('mic').textContent = '■ Send voice'; controls();
    } catch (exc) { micStream?.getTracks().forEach(track => track.stop()); recorder = null; error(exc.message); controls(); }
  };
  $('hands-free').onchange = async () => {
    if (!$('hands-free').checked) { disableHands(); state('', 'Hands-free off.'); return; }
    if (speechBusy || speechDraining || active || recorder || pendingRemote) { $('hands-free').checked=false; error('Wait for the current turn to finish, then enable hands-free.'); return; }
    error(); stopSpeech(); $('spoken').checked=!dictationSession;
    if (!window.ApexHandsFree) { $('hands-free').checked=false; error('Reload the companion to load hands-free controls.'); return; }
    hands = new window.ApexHandsFree({
      threshold: () => Number($('mic-threshold').value),
      // The speech model, when chosen and installed intact; otherwise loudness.
      loadModel: async (context, stream) => {
        if ($('speech-detector').value !== 'model' || !window.ApexSpeechModel) return null;
        const model = await (await request('/api/companion/speech-model')).json();
        if (!model.installed) throw Error(model.problem);
        return window.ApexSpeechModel.attach({context, stream, version: model.version});
      },
      // Talking over a reply — while it is written or spoken — stops it.
      bargeWatch: () => $('barge-in').checked && Boolean(active || speechBusy || speechDraining),
      onBarge: interrupt,
      onState: text => {
        if (text === 'ready') { resumeHands(); return; }
        if (!active && !speechBusy) state(text.startsWith('Listening') ? 'listening' : 'thinking', text);
        if (text.startsWith('Listening · pause')) { lastInteraction=Date.now(); liveWarm(); }
        $('mic-note').textContent=text; controls();
      },
      onError: exc => { disableHands(); error(exc.message); state('', 'Hands-free stopped.'); },
      onSegment: async (blob, epoch) => {
        // Hands-free: your speech ended at the last voiced frame, not when the
        // 1.2 s silence timer fired — that wait is part of what you feel.
        timingStart('hands_free', hands.lastVoice || performance.now());
        timing.detector = hands.detector;
        const mic = hands, dictation = dictationSession;
        handsRequest=new AbortController();
        const text=await transcribeBlob(blob,handsRequest.signal);
        if (hands !== mic || !mic.enabled || mic.epoch!==epoch || dictationSession !== dictation) return;
        if (dictationSession) {
          const session = dictationSession;
          if (!text.trim()) return;
          bubble('user', text);
          try {
            await window.pywebview.api.dictate(text.trim() + ' ', session.generation);
            if (dictationSession === session) state('listening', `Written in ${session.title} · keep talking or ${desktopKeyLabel} to stop`);
          } catch (exc) {
            disableHands();
            $('message').value = text; error(exc.message);
            await window.pywebview.api.expand();
          }
          timing = null;
          return;
        }
        const cut = barged; barged = null;
        if (cut && soundsLike(text, cut.said)) {
          // Her own voice through the speakers, not you: say so, send nothing.
          timing = null;
          error('That interruption sounded like Celine\'s own voice from the speakers. Use headphones, or turn off "Interrupt by talking".');
          return;
        }
        // The interrupted reply may still be winding down (a stop in flight,
        // the last voice section being received); send() refuses until then.
        const busy = () => active || speechBusy || speechDraining;
        for (let i = 0; i < 150 && busy(); i++) await new Promise(r => setTimeout(r, 100));
        // Not awaited: the microphone counts as busy until this returns, and
        // it must be free to hear you talk over the reply this starts.
        if (text.trim()) { $('message').value=text; send(text, false, null, true); }
        else timing = null;
      }
    });
    await hands.start(); controls();
    $('mic-note').title = hands.modelProblem || '';   // why the model is off, on hover
  };
  $('check-in').onchange = () => {
    lastCheck=Date.now();
    if ($('check-in').checked && !shareStream) { $('check-in').checked = false; error('Share a screen first to enable proactive comments.'); }
    else if ($('check-in').checked) error('Proactive comments send periodic screen snapshots to your selected AI provider and use credits. Apex stays quiet when there is nothing useful to add.');
    controls();
  };
  setInterval(() => {
    const now=Date.now(), interval=Number($('check-frequency').value)*1000;
    if (!$('check-in').checked || !shareStream || active || recorder || hands?.busy || speechBusy || speechDraining || root.classList.contains('speaking')) return;
    if (now-lastCheck<interval || now-lastInteraction<20000 || $('message').value.trim()) return;
    lastCheck=now;
    send('Optional screen comment.', true);
  }, 1000);
  $('new').onclick = () => { stopSpeech(); threadId = null; localStorage.removeItem('apex_companion_thread'); $('messages').replaceChildren($('welcome')); error(); };
  $('float').onclick = async () => {
    error();
    if (pip) { pip.close(); return; }
    try {
      if (!window.documentPictureInPicture) throw new Error('Floating mode needs a desktop browser with Document Picture-in-Picture support. You can use this page beside your work.');
      pip = await window.documentPictureInPicture.requestWindow({width: 440, height: 760});
      const style = pip.document.createElement('link'); style.rel = 'stylesheet'; style.href = new URL('/static/companion.css', location.origin).href;
      pip.document.head.append(style); pip.document.title = 'Apex companion'; pip.document.body.append(root);
      $('float').textContent = 'Return ↙';
      pip.addEventListener('pagehide', () => { document.body.prepend(root); pip = null; $('float').textContent = 'Float ↗'; setCompact(false); }, {once: true});
    } catch (exc) { error(exc.message); }
  };
  // --- Bubble: shrink to a small floating companion (orb + last reply + mic) ----
  function setCompact(on) {
    if (on) root.dataset.compact = '1'; else delete root.dataset.compact;
    $('bubble-mode').setAttribute('aria-pressed', on ? 'true' : 'false');
    if (pip) { try { pip.resizeTo(on ? 320 : 440, on ? 400 : 760); } catch (_) {} }
  }
  $('bubble-mode').onclick = () => setCompact(!root.dataset.compact);
  // In bubble mode the orb is the expand control; clicking it opens back out.
  $('presence').addEventListener('click', e => {
    if (root.dataset.compact && !e.target.closest('button')) setCompact(false);
  });
  // --- Look now: Ctrl+Alt+C / "Hey Celly" on the laptop ---------------------
  // The server captures the screen; this page is what answers, out loud.
  const LOOK_DEFAULT = 'Look at my screen right now and help me with what I\'m doing.';
  let lookAfter = -1, looking = false;
  async function lookLoop() {
    if (looking || drive || desktopConnected) return;
    looking = true;
    while (true) {
      try {
        const data = await (await request(`/api/companion/look?after=${lookAfter}`)).json();
        lookAfter = data.seq;
        // Not awaited: while Celine answers one, the next press must still be
        // heard — answerLook cuts off whatever she is saying.
        if (data.item?.kind === 'talk') talkHotkey();
        else if (data.item) answerLook(data.item);
      } catch (_) {
        await new Promise(r => setTimeout(r, 3000));     // server restarting, or signed out
      }
    }
  }
  // Ctrl+Alt+T from anywhere: Voice mode on, or off if it is on.
  async function talkHotkey() {
    if (voiceMode) { stop(); return; }
    // A key pressed in another window is not a click on this page: until the
    // page has had one, the browser keeps its microphone and sound shut.
    if (!desktopConnected && navigator.userActivation && !navigator.userActivation.hasBeenActive) {
      error('Click anywhere on this page once, then press Ctrl+Alt+T again — the browser needs one click before Celine can listen and speak.');
      return;
    }
    // Still saying an earlier reply? The press means "listen to me now":
    // she stops, rather than the press being refused until she finishes.
    stopSpeech();
    const busy = () => active || recorder || speechBusy || speechDraining;
    for (let i = 0; i < 100 && busy(); i++) await new Promise(r => setTimeout(r, 100));
    if (busy()) { error('Celine is still working on a reply — press Ctrl+Alt+T again when it is done.'); return; }
    enterVoiceMode().catch(exc => { leaveVoiceMode(); error(exc.message); });
  }
  // --- Live screen: Ctrl+Alt+C starts a session, not a single look -------
  // Voice mode, in Work mode (so she can act: open pages, click, type), and
  // every turn carries a picture of the screen taken the moment you spoke.
  // Ctrl+Alt+C again, Esc or Stop ends it.
  let liveScreen = null;          // {mode}: what to put back afterwards
  async function startLive() {
    if (liveScreen) return true;
    if (!desktopConnected && navigator.userActivation && !navigator.userActivation.hasBeenActive) {
      error('Click anywhere on this page once so Celine can listen and speak — then Ctrl+Alt+C starts a live session. This time she answers once.');
      return false;
    }
    if (!voiceMode) {
      entering = enterVoiceMode();
      try { await entering; }
      catch (exc) { disableHands(); error(exc.message); }
    }
    if (!voiceMode) return false;                  // no mic or no voice: one answer only
    liveScreen = {mode: $('mode').value};
    // Native screen help preserves the user's chosen mode. Drawing is
    // available in Discuss; controlling apps still requires selecting Work.
    $('mode').value = desktopConnected ? liveScreen.mode : 'work'; $('mode').onchange();
    root.dataset.live = '1';
    $('voice-exit').textContent = desktopConnected ? `● Screen help · ${desktopKeyLabel} / Stop` : '● Live screen · Stop · Esc';
    return true;
  }
  function endLive() {
    if (!liveScreen) return;
    $('mode').value = liveScreen.mode; $('mode').onchange();
    liveScreen = null;
    delete root.dataset.live;
    $('voice-exit').textContent = 'Stop · Esc';
  }
  async function answerLook(item) {
    const invocation = desktopEpoch;
    // Pressed again during a session: that ends it. ("Hey Celly" inside a
    // session is a question, not an off switch.)
    if (liveScreen && item.source === 'hotkey') { stop(); return; }
    // It was asked for right now: whatever Celine was saying gives way.
    stopSpeech();
    // Stopping speech finishes asynchronously; send() refuses while any of
    // this is still true, and would drop the request without a word.
    const busy = () => active || recorder || speechBusy || speechDraining;
    for (let i = 0; i < 600 && busy(); i++) {
      if (desktopConnected && invocation !== desktopEpoch) return;
      await new Promise(r => setTimeout(r, 100));
    }
    if (busy()) { error('Celine was busy and could not look — press the hotkey again.'); return; }
    if (desktopConnected && invocation !== desktopEpoch) return;
    const listening = await startLive();
    if (desktopConnected && invocation !== desktopEpoch) return;
    if (desktopConnected && !listening) {
      // Screen help can still answer in text when microphone access fails.
      // The compact voice window is too short for the full chat composer.
      await window.pywebview.api.expand();
      if (invocation !== desktopEpoch) return;
    }
    await send(item.question || LOOK_DEFAULT, false, null, Boolean(hands?.enabled), {seq: item.seq});
  }
  async function boot() {
    const status = await (await request('/api/status')).json();
    serverStatus = status;
    if ($('login').open) $('login').close();
    // A successful boot clears whatever the last failure was. Without this the
    // 401 raised before the token was entered leaves its red banner on screen
    // for the rest of the session — the login handler cleared #login-error and
    // not this one — so a page that is working correctly reads as broken.
    error('');
    if (threadId) {
      const data = await (await request(`/api/chat/threads/${threadId}`)).json();
      $('messages').replaceChildren();
      for (const item of data.messages || []) bubble(item.role === 'user' ? 'user' : 'agent', item.text);
      if (!data.messages?.length) { threadId = null; localStorage.removeItem('apex_companion_thread'); $('messages').append($('welcome')); }
    }
    state('', status.agent_ready === false ? 'Apex agent is not connected yet. Start Apex, then try a message.' : 'Ready when you are.'); controls();
    loadVoiceboxProfiles();
    probeStreaming();
    if (!desktopConnected) lookLoop();
    toParent({apex: 'ready'});
    if (drive) {
      await refreshJobs();
      if (pendingRemote) send(pendingRemote.message || 'Reconnected task', false, pendingRemote);
    }
  }
  $('login-form').onsubmit = async event => {
    event.preventDefault(); localStorage.setItem('apex_token', $('token').value.trim());
    try { await boot(); $('token').value = ''; $('login-error').textContent = ''; }
    catch (exc) { $('login-error').textContent = exc.message; }
  };
  $('login').addEventListener('cancel', event => event.preventDefault());
  window.addEventListener('pagehide', () => { disableHands(); stopShare(); stopSpeech(); recordingEpoch++; micStream?.getTracks().forEach(track => track.stop()); });
  $('recover').onclick = () => { if (pendingRemote) send(pendingRemote.message || 'Reconnected task', false, pendingRemote); };
  $('refresh-jobs').onclick = () => refreshJobs().catch(exc => error(exc.message));
  $('jobs').onchange = () => {
    if ($('jobs').value) send('Reconnected task', false, {turn_id: $('jobs').value, existing: true});
  };
  if (drive) {
    document.body.classList.add('drive'); document.title = 'Apex · Car companion';
    $('remote-panel').hidden = false;
    root.querySelector('h1').textContent = 'Your Apex, along for the ride.';
    root.querySelector('.eyebrow').textContent = 'CONNECTED TO YOUR COMPUTER';
    for (const id of ['share', 'review', 'float', 'bubble-mode', 'check-in', 'screen-status']) $(id).hidden = true;
    $('check-in').parentElement.hidden = true;
    $('capabilities').textContent = `Microphone: ${navigator.mediaDevices?.getUserMedia && window.MediaRecorder ? 'available to request' : 'unavailable — use text or your phone'} · Device speech: ${window.speechSynthesis ? 'available' : 'unavailable'}`;
    $('welcome').querySelector('h2').textContent = 'What should we work on?';
    $('welcome').querySelector('p').textContent = 'Talk through a decision, or switch to Work and ask Apex to run a task on your computer.';
    root.querySelector('footer').firstChild.textContent = 'Tasks run on your Apex host. ';
    // Voice first: one big button into talk-only mode (Celine, hands-free).
    const talk = document.createElement('button');
    talk.id = 'car-talk'; talk.className = 'car-talk'; talk.textContent = '🎙 Talk with Celine';
    talk.onclick = () => $('voice-mode').click();
    const link = document.createElement('p');
    link.id = 'car-link'; link.className = 'car-link'; link.setAttribute('role', 'status'); link.dataset.state = 'checking';
    link.textContent = 'Checking the connection to your Apex…';
    $('remote-panel').prepend(talk, link);
    // Car layout: what you need while driving at the top (talk, link light),
    // and every setting folded away. Same elements as the desktop companion.
    root.querySelector('.presence').after($('remote-panel'));
    const settings = document.createElement('details');
    settings.className = 'car-settings';
    const summary = document.createElement('summary'); summary.textContent = 'Settings';
    settings.append(summary, root.querySelector(':scope > .toolbar'), root.querySelector('.settings'), $('hands-note'), $('mode-hint'), $('capabilities'));
    $('remote-panel').after(settings);
    $('check-frequency').parentElement.hidden = true;     // no screen sharing in the car
    addEventListener('online', checkLink); addEventListener('offline', checkLink);
    checkLink();
    // /drive#orb: the orb screen for a dash display or a mounted tablet. Just
    // the orb, its state and the last exchange; one tap starts it (a browser
    // needs one before it may use the microphone), and the screen stays awake.
    if (location.hash === '#orb') {
      document.body.classList.add('orb-screen');
      root.querySelector('.presence').append(link);
      const start = document.createElement('button');
      start.id = 'orb-start'; start.className = 'orb-start'; start.type = 'button';
      start.innerHTML = '<span class="orb" aria-hidden="true"><span></span></span><span>Tap to start Apex</span>';
      start.onclick = async () => {
        start.hidden = true;
        await enterVoiceMode().catch(exc => { leaveVoiceMode(); error(exc.message); });
        if (voiceMode) keepAwake(); else start.hidden = false;
      };
      document.body.append(start);
      document.addEventListener('visibilitychange', () => { if (!document.hidden && voiceMode) keepAwake(); });
    }
  }
  let wakeLock = null;
  async function keepAwake() {
    try { if (!wakeLock || wakeLock.released) wakeLock = await navigator.wakeLock?.request('screen'); } catch (_) {}
  }
  if (workspace) {
    root.dataset.workspace = workspace;
    root.querySelector('h1').textContent = 'Let’s shape it together.';
    $('screen-status').textContent = workspace === 'assembly' ? 'Your selected study component is attached to each message.' : 'Your selected board object is attached to each message.';
  }
  // A native bridge is authenticated to this exact local page. A URL query
  // alone never bypasses browser activation or grants desktop credentials.
  async function desktopBoot() {
    if (desktopRequested) {
      if (typeof window.pywebview?.api?.connect !== 'function') await new Promise(resolve => {
        // WebView creates api={} before it injects the callable methods. A
        // cold start must wait for the completed bridge, not merely the object.
        const timeout = setTimeout(() => state('', 'The native window is still starting…'), 15000);
        window.addEventListener('pywebviewready', () => { clearTimeout(timeout); resolve(); }, {once:true});
      });
      const info = await window.pywebview.api.connect();
      if (info.desktop !== true) throw new Error('Desktop Companion could not authenticate.');
      if (info.token) localStorage.setItem('apex_token', info.token);
      desktopConnected = true; document.body.classList.add('desktop-companion');
      $('float').hidden = true; $('bubble-mode').hidden = true;
      $('share').hidden = true; $('review').hidden = true;
      const expand = document.createElement('button'); expand.id = 'desktop-chat'; expand.textContent = 'Chat';
      expand.onclick = async () => {
        desktopEpoch++; disableHands();
        try { await window.pywebview.api.expand(); } catch (exc) { error(exc.message); }
      };
      const nav = root.querySelector('header nav');
      nav.querySelectorAll('a').forEach(link => { link.hidden = true; });
      [...nav.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).forEach(node => node.remove());
      nav.append(expand);
      const task = document.createElement('select'); task.id = 'desktop-task'; task.setAttribute('aria-label','F8 action');
      task.innerHTML = '<option value="screen">Screen help</option><option value="dictate">Dictate</option>';
      task.value = localStorage.getItem('apex_desktop_task') === 'dictate' ? 'dictate' : 'screen';
      task.onchange = async () => {
        desktopEpoch++; disableHands(); stopSpeech();
        desktopShareEnabled = false;
        try {
          await window.pywebview.api.choose_mode(task.value);
          localStorage.setItem('apex_desktop_task',task.value);
          state('', task.value === 'dictate' ? `Click a field in your app, then press ${desktopKeyLabel} to dictate.` : `${desktopKeyLabel} opens screen help.`);
        } catch (exc) { error(exc.message); }
      };
      await window.pywebview.api.choose_mode(task.value);
      const draw = document.createElement('button'); draw.id = 'desktop-draw'; draw.textContent = 'Draw';
      draw.onclick = async () => {
        if (dictationSession) disableHands();
        try { await window.pywebview.api.sketch(); state('', 'Draw, write or sketch · Done keeps your marks on the live screen.'); }
        catch (exc) { error(exc.message); }
      };
      const tasks = document.createElement('div'); tasks.className = 'desktop-actions'; tasks.append(task,draw);
      if (info.can_follow) {
        // Ride beside the mouse pointer as a small bubble, like a cursor buddy.
        const follow = document.createElement('button'); follow.id = 'desktop-follow'; follow.textContent = 'Follow';
        follow.title = 'Keep this bubble beside your mouse pointer';
        const show = on => { follow.setAttribute('aria-pressed', on ? 'true' : 'false'); setCompact(on); };
        show(!!info.follow);
        follow.onclick = async () => {
          const on = follow.getAttribute('aria-pressed') !== 'true';
          try { const r = await window.pywebview.api.follow(on); show(!!r.follow);
                state('', r.follow ? 'Following your cursor. Click Follow again to send me back to the corner.' : 'Back in the corner.'); }
          catch (exc) { error(exc.message); }
        };
        tasks.append(follow);
      }
      root.querySelector('header').after(tasks);
      const settings = document.createElement('details'); settings.id = 'desktop-settings';
      const summary = document.createElement('summary'); summary.textContent = 'Voice and behavior settings';
      settings.append(summary);
      const controls = root.querySelector('.settings'); controls.before(settings);
      settings.append(root.querySelector('.toolbar'), controls, $('hands-note'));
      const hint = document.createElement('p'); hint.className = 'desktop-hotkey-hint';
      const key = (info.hotkey || '<f8>').replace(/[<>]/g, '').toUpperCase();
      desktopKeyLabel = key;
      const label = combo => (combo || '').replace(/[<>]/g, '').split('+').map(k => k.length === 1 ? k.toUpperCase() : k[0].toUpperCase() + k.slice(1)).join('+');
      const extras = [info.draw_hotkey && `${label(info.draw_hotkey)}: draw`, info.follow_hotkey && `${label(info.follow_hotkey)}: follow cursor`].filter(Boolean);
      hint.textContent = [`${key}: selected action / stop`, ...extras, 'Esc: stop and hide'].join(' · ');
      root.querySelector('header').after(hint);
    }
    await boot();
    if (desktopConnected) await window.pywebview.api.ready();
  }
  window.ApexDesktop = {
    activate(item) {
      if (!desktopConnected) return;
      desktopEpoch++;
      if (dictationSession && item.kind !== 'dictate') disableHands();
      if (item.kind !== 'stop') desktopShareEnabled = item.kind === 'look';
      $('screen-status').textContent = desktopShareEnabled ? 'Your screen is included with each question.' : 'Screen help is off.';
      const task = item.kind === 'stop' ? stop() : item.kind === 'dictate' ? startDictation(item)
        : item.kind === 'dictation_error' ? Promise.resolve(error(item.error)) : item.kind === 'talk' ? talkHotkey() : answerLook(item);
      Promise.resolve(task).catch(exc => error(exc.message));
    },
    stop: () => desktopConnected ? stop() : Promise.resolve(),
    // The follow hotkey changed it natively: keep the button and layout in step.
    followChanged(on) {
      const b = root.querySelector('#desktop-follow');   // created after startup, so not in $'s map
      if (b) b.setAttribute('aria-pressed', on ? 'true' : 'false');
      setCompact(!!on);
      state('', on ? 'Following your cursor.' : 'Back in the corner.');
    },
  };
  async function startDictation(item) {
    const invocation = desktopEpoch;
    disableHands(); stopSpeech();
    if (active) interrupt(performance.now());
    for (let i=0; i<100 && (active || recorder || speechBusy || speechDraining); i++) await new Promise(resolve=>setTimeout(resolve,100));
    if (invocation !== desktopEpoch) return;
    if (active || recorder || speechBusy || speechDraining) { error('The earlier conversation is still stopping. Press F8 to stop, then start dictation again.'); return; }
    dictationSession = {generation:item.generation,title:item.target.title,spoken:$('spoken').checked};
    root.dataset.task='dictate';
    desktopShareEnabled = false;
    $('screen-status').textContent = `Writing into ${item.target.title} · screen snapshots off`;
    $('hands-free').checked = true;
    try { await $('hands-free').onchange(); }
    catch (exc) { disableHands(); dictationSession = null; error(exc.message); await window.pywebview.api.expand(); return; }
    if (invocation !== desktopEpoch) { disableHands(); return; }
    if (hands?.enabled) {
      root.dataset.view = 'voice'; $('voice-exit').hidden=false;
      $('voice-exit').textContent = `● Dictating · ${desktopKeyLabel} / Stop`;
      state('listening',`Dictating into ${item.target.title} · pause to write`);
    } else { disableHands(); await window.pywebview.api.expand(); }
  }
  desktopBoot().catch(exc => {
    state('', 'Apex is not connected yet.'); error(exc.message);
    if (desktopRequested) window.pywebview?.api?.report_error?.(exc.message).catch(() => {});
  });
})();

