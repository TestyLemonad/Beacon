#!/usr/bin/env node
/**
 * Browser regression for call media, without Firebase or real users.
 * Requires an externally installed Playwright and Chromium (no app dependencies):
 * PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs CHROMIUM_PATH=/path/to/chromium \
 *   node tools/test-calls.mjs
 * Without these variables, uses an available `playwright` installation/browser.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const source = (await readFile(new URL('../ui/calls.js', import.meta.url), 'utf8'))
  .replace(/^import .*;\r?\n/gm, '')
  .replace(/^export /gm, '');
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
});

try {
  const page = await browser.newPage();
  const results = await page.evaluate(async (source) => {
    const waitFor = async (predicate, label) => {
      const deadline = performance.now() + 8000;
      while (!await predicate()) {
        if (performance.now() > deadline) throw new Error(`Timeout: ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    const ctx = new AudioContext();
    await ctx.resume();
    const makeStream = (video) => {
      const oscillator = ctx.createOscillator();
      const destination = ctx.createMediaStreamDestination();
      oscillator.connect(destination);
      oscillator.start();
      const stream = destination.stream;
      if (video) stream.addTrack(makeCamera());
      return stream;
    };
    const cameraTimers = [];
    function makeCamera() {
      const canvas = document.createElement('canvas');
      canvas.width = 160;
      canvas.height = 120;
      const paint = () => {
        const context = canvas.getContext('2d');
        context.fillStyle = `hsl(${performance.now() % 360}, 80%, 50%)`;
        context.fillRect(0, 0, 160, 120);
      };
      paint();
      cameraTimers.push(setInterval(paint, 50));
      return canvas.captureStream(20).getVideoTracks()[0];
    }
    // about:blank has no capture devices. Only acquisition is stubbed;
    // SDP, ICE, RTP, receiver tracks and media playback use the real browser.
    Object.defineProperty(navigator, 'mediaDevices', { value: {
      getUserMedia: async () => new MediaStream([makeCamera()]),
      enumerateDevices: async () => [],
    } });
    const reports = [];
    for (const type of ['audio', 'video']) {
      let data;
      const watchers = new Set();
      const candidates = { callerCandidates: [], calleeCandidates: [] };
      const listeners = {};
      const emit = () => { for (const callback of watchers) callback(structuredClone(data)); };
      const Calls = {
        CALL_TYPE_AUDIO: 'audio', CALL_TYPE_VIDEO: 'video', ICE_SERVERS: [], CALL_RING_TIMEOUT: 60,
        CALL_STATUS: { RINGING: 'ringing', ACCEPTED: 'accepted', ENDED: 'ended' },
        createCallId: () => 'test-call',
        loadIceServers: async () => [],
        setupCallDisconnect: () => () => {},
        cancelCallDisconnect: async () => {},
        createCall: async (info) => { data = { ...info, status: 'ringing' }; },
        writeOffer: async (_, offer) => { data.offer = { type: offer.type, sdp: offer.sdp }; emit(); },
        writeAnswer: async (_, answer) => { data.answer = { type: answer.type, sdp: answer.sdp }; emit(); },
        getCall: async () => structuredClone(data),
        updateCallStatus: async (_, status) => { data.status = status; emit(); },
        setCameraState: async (_, uid, on) => { (data.camera ||= {})[uid] = on; emit(); },
        subscribeToCall: (_, callback) => {
          watchers.add(callback);
          callback(structuredClone(data));
          return () => watchers.delete(callback);
        },
        sendCandidate: async (_, side, candidate) => {
          candidates[side].push(candidate);
          listeners[side]?.(candidate);
        },
        subscribeToCandidates: (_, side, callback) => {
          listeners[side] = callback;
          for (const candidate of candidates[side]) callback(candidate);
          return () => { delete listeners[side]; };
        },
        setupCallDisconnect: () => () => {},
        removeIncomingCall: async () => {},
      };
      const createClient = (uid, peer) => {
        const elements = {};
        const dom = new Proxy(elements, { get: (_, key) => {
          if (!elements[key]) {
            const tag = /Video$/.test(key) ? 'video' : /Audio$/.test(key) ? 'audio' : 'div';
            const element = document.createElement(tag);
            if (tag === 'video' || tag === 'audio') {
              element.autoplay = true;
              element.playsInline = true;
            }
            document.body.append(element);
            elements[key] = element;
          }
          return elements[key];
        } });
        const state = { user: { uid }, profile: {}, chats: new Map([['chat', { type: 'private' }]]),
          activeChatId: 'chat', blocked: new Set() };
        const stream = makeStream(type === 'video');
        const factory = new Function('Calls', 'Chat', 'dom', 'state', 'applyProfileAvatar',
          'getPrivatePeerUid', 'getProfileName', 'hydrateUsers', 'toast', 'stream', 'requireConnection', `${source}
          openLocalMedia = async () => stream;
          return { call, startCall, acceptIncoming, syncRemoteTracks, applyRemoteStream,
            prepareAudioOutput, toggleSpeaker, remoteMediaElement,
            toggleMute, toggleMinimize, toggleCamera, closePeerConnection, resetCallObject, resetCallUi,
            setIncoming: (value) => { incoming = value; } };
        `);
        const notices = [];
        const client = factory(Calls, { getCachedUserProfile: () => ({}) }, dom, state, () => {},
          () => peer, () => peer, async () => {}, (text, kind) => {
            notices.push({ text, kind });
            if (kind === 'error') throw new Error(text);
          }, stream, () => true);
        return { ...client, dom, stream, notices };
      };
      const caller = createClient('caller', 'callee');
      const callee = createClient('callee', 'caller');
      const clients = [caller, callee];
      try {
        await caller.startCall(type);
        callee.setIncoming({ callId: 'test-call', callerUid: 'caller', type });
        await callee.acceptIncoming();
        await waitFor(() => clients.every(({ call }) => call.pc?.connectionState === 'connected'), 'connect');
        const playing = () => clients.every(({ dom }) => dom.callRemoteVideo.readyState >= 2
          && dom.callRemoteVideo.currentTime > 0 && !dom.callRemoteVideo.paused);
        await waitFor(playing, `${type}: two-way playback`);
        await waitFor(async () => {
          const stats = await Promise.all(clients.map(({ call }) => call.pc.getStats()));
          return stats.every((report) => [...report.values()].some((entry) => entry.type === 'inbound-rtp'
            && entry.kind === 'audio' && entry.totalAudioEnergy > 0));
        }, `${type}: non-silent RTP received by both peers`);
        for (const client of clients) {
          const transceivers = client.call.pc.getTransceivers();
          if (transceivers.length !== 2 || transceivers.some((t) => t.currentDirection !== 'sendrecv')) {
            throw new Error('Expected exactly two bidirectional negotiated transceivers');
          }
          const audio = client.call.remotePlaybackStream.getAudioTracks();
          if (audio.length !== 1 || audio[0].muted) throw new Error('Missing remote audio');
          const before = client.dom.callRemoteVideo.srcObject;
          client.syncRemoteTracks();
          client.applyRemoteStream();
          if (client.dom.callRemoteVideo.srcObject !== before) throw new Error('Playback stream unnecessarily replaced');
        }
        if (type === 'audio') {
          for (const client of clients) {
            if (client.dom.callRemoteVideo.srcObject.getVideoTracks().length) throw new Error('Dormant video in audio playback');
          }
          // Activate each reserved video sender without renegotiation, then turn it off.
          for (const [sender, receiver, uid] of [[callee, caller, 'callee'], [caller, callee, 'caller']]) {
            await sender.toggleCamera();
            await waitFor(() => receiver.dom.callRemoteVideo.videoWidth > 0
              && receiver.call.remotePlaybackStream.getVideoTracks().length === 1, `${uid}: camera on`);
            await sender.toggleCamera();
            await waitFor(() => receiver.call.remotePlaybackStream.getVideoTracks().length === 0
              && receiver.dom.callRemoteVideo.readyState >= 2, `${uid}: camera off, audio continues`);
          }
        }
        for (const client of clients) {
          client.toggleMute();
          if (client.stream.getAudioTracks()[0].enabled) throw new Error('Mute failed');
          client.toggleMute();
          if (!client.stream.getAudioTracks()[0].enabled) throw new Error('Unmute failed');
          client.toggleMinimize();
        }
        const before = clients.map(({ dom }) => dom.callRemoteVideo.currentTime);
        await waitFor(() => clients.every(({ dom }, i) => dom.callRemoteVideo.currentTime > before[i] + 0.2), 'playback advances');

        // Emulate Samsung/Android Chrome: setSinkId exists, but no real
        // speaker/earpiece routes are exposed. The fallback must change the
        // playing element, including during a video call.
        const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
        const originalSetSinkId = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'setSinkId');
        const originalEnumerateDevices = navigator.mediaDevices.enumerateDevices;
        try {
          Object.defineProperty(navigator, 'userAgent', {
            configurable: true,
            value: 'Mozilla/5.0 (Linux; Android 14; SM-A256B) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
          });
          Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', {
            configurable: true,
            writable: true,
            value: async function setSinkId(deviceId) { this.dataset.testSinkId = deviceId; },
          });
          navigator.mediaDevices.enumerateDevices = async () => [
            { kind: 'audiooutput', deviceId: 'default', label: '' },
          ];

          for (const client of clients) {
            await client.prepareAudioOutput();
            if (client.call.audioOutputMode !== 'element') {
              throw new Error('Mobile setSinkId without selectable routes must use element playback');
            }
            await client.toggleSpeaker();
            if (client.call.speakerOn) throw new Error('Speaker toggle did not turn off');
            if (!client.dom.callRemoteAudio.srcObject) throw new Error('Speaker toggle did not attach the audio element');
            if (client.dom.callRemoteAudio.muted) throw new Error('Fallback audio element is unexpectedly muted');

            if (type === 'video') {
              if (!client.dom.callRemoteVideo.muted
                  || client.dom.callRemoteVideo.srcObject?.getVideoTracks().length !== 1
                  || client.dom.callRemoteVideo.srcObject?.getAudioTracks().length !== 0) {
                throw new Error('Video must stay visible and muted while audio uses the earpiece element');
              }
            } else if (client.dom.callRemoteAudio.srcObject.getVideoTracks().length) {
              throw new Error('Audio-only call unexpectedly attached video to the audio element');
            }

            await client.toggleSpeaker();
            if (!client.call.speakerOn) throw new Error('Speaker toggle did not turn on');
            if (!client.dom.callRemoteVideo.srcObject
                || client.dom.callRemoteAudio.srcObject) {
              throw new Error('Speaker toggle did not restore video-element playback');
            }
          }

          if (type === 'audio') {
            navigator.mediaDevices.enumerateDevices = async () => [
              { kind: 'audiooutput', deviceId: 'speaker-id', label: 'Built-in Speaker' },
              { kind: 'audiooutput', deviceId: 'earpiece-id', label: 'Earpiece' },
            ];
            const client = caller;
            await client.prepareAudioOutput();
            if (client.call.audioOutputMode !== 'sink'
                || client.dom.callRemoteVideo.dataset.testSinkId !== 'speaker-id') {
              throw new Error('Named speaker output was not selected');
            }
            await client.toggleSpeaker();
            if (client.call.speakerOn || client.dom.callRemoteVideo.dataset.testSinkId !== 'earpiece-id') {
              throw new Error('Named earpiece output was not selected');
            }
            await client.toggleSpeaker();
            if (!client.call.speakerOn || client.dom.callRemoteVideo.dataset.testSinkId !== 'speaker-id') {
              throw new Error('Named speaker output was not restored');
            }
          }
        } finally {
          navigator.mediaDevices.enumerateDevices = originalEnumerateDevices;
          if (originalSetSinkId) {
            Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', originalSetSinkId);
          } else {
            delete HTMLMediaElement.prototype.setSinkId;
          }
          if (originalUserAgent) {
            Object.defineProperty(navigator, 'userAgent', originalUserAgent);
          } else {
            delete navigator.userAgent;
          }
        }

        reports.push({ type, bidirectionalPlayback: true, transceivers: clients.map(({ call }) => call.pc.getTransceivers().length) });
      } finally {
        for (const client of clients) {
          client.closePeerConnection();
          client.resetCallObject();
          client.resetCallUi();
          if (client.call.remotePlaybackStream || client.dom.callRemoteVideo.srcObject) throw new Error('Playback not cleared');
        }
      }
    }
    for (const timer of cameraTimers) clearInterval(timer);
    await ctx.close();
    return reports;
  }, source);
  assert.equal(results.length, 2);
  console.log(JSON.stringify(results, null, 2));
  console.log('PASS: audio/video calls, camera on/off, stable playback, mute, minimize, cleanup');
} finally {
  await browser.close();
}
