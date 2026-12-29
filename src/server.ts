import type { ViewRequest, ViewResponse } from "./live";

export * from "./agentLinks";

/**
 * Realistic Avatars, server side: a photorealistic avatar that speaks your agent's voice, streamed to your users.
 * One LiveAvatar per conversation. It holds your API key, so it runs on your server, never in the browser.
 *
 *   const avatar = await LiveAvatar.start({ apiKey, avatar: "your-avatar-id" })
 *   tts.on("data", (pcm) => avatar.pushAudio(pcm))
 *
 * Direct output (the default) streams the avatar and its voice to your page over WebRTC: give the page one route
 * that calls `handleView` (see LiveAvatarView in "@talkingavatar/sdk/live"). With `livekit`, the avatar
 * joins your LiveKit room instead.
 */

export const DEFAULT_API_URL = "wss://api.talking-avatar.dev";
const REQUEST_TIMEOUT_MS = 15000;
const START_TIMEOUT_MS = 30000;
const PIECE_BYTES = 256 * 1024; // audio is sent in pieces; the API takes messages up to 1 MB
const OPEN = 1;

export type SampleRate = 8000 | 12000 | 16000 | 24000 | 48000;

export interface LiveAvatarOptions {
  /** Your tav_… API key, from the dashboard. Billed per minute from start until close. */
  apiKey: string;
  /** Which avatar: an ID from the dashboard's Quickstart. */
  avatar: string;
  /** Your TTS audio's sample rate (PCM16 mono). Default 24000. */
  sampleRate?: SampleRate;
  /**
   * The avatar model: "realx-1.0", realX 1.0 (1280x720), our latest and most expressive duplex model (it listens and
   * reacts while the user talks; every stock avatar and your custom realX avatars). Pass it: left out, the session
   * runs on the older model (832x468), kept for existing integrations.
   */
  model?: "realx-1.0";
  /** How much expression the avatar shows, from 0 to 1. Default 0.5. Only with model "realx-1.0". */
  expressivity?: number;
  /**
   * The video's shape: "landscape" (1280x720, the default) or "portrait" (404x720, upright: the middle of the
   * landscape video, over the avatar). Only with model "realx-1.0". width and height say what it streams.
   */
  orientation?: "landscape" | "portrait";
  /**
   * How long start() waits for the avatar to go live, in ms. Default 30000. Then it closes the connection (billing only
   * starts once the avatar is live) and rejects with a LiveAvatarError, code 0.
   */
  timeoutMs?: number;
  /**
   * Publish into your LiveKit room instead of streaming directly: your LiveKit URL and a token you mint for the
   * avatar's participant (publish only). We never see your LiveKit secrets. The video track is named "avatar".
   */
  livekit?: {
    url: string;
    token: string;
    /** Also publish the voice, in sync with the lips (recommended). Default true. False: you play it yourself. */
    publishAudio?: boolean;
    /** The voice track's name. Default "avatar-audio". */
    audioTrackName?: string;
  };
  /** The API's URL. Default DEFAULT_API_URL. */
  url?: string;
  /** A WebSocket class, for Node < 22: `import WebSocket from "ws"`. Default: the global WebSocket. */
  WebSocket?: WebSocketClass;
}

export interface LiveAvatarEvents {
  /** The avatar started speaking (a response's first audio is playing). */
  speechStarted: () => void;
  /** Everything queued has played: `playedMs` of this response were heard. */
  speechEnded: (playedMs: number) => void;
  /** The stream recovered from a dropped connection. LiveAvatarView reconnects by itself. */
  republished: () => void;
  /** The session ended. 1000: you closed it. See LiveAvatarError for the others. */
  close: (code: number, reason: string) => void;
}

/**
 * Why a session failed or ended: `code` is the WebSocket close code (4001 key, 4002 out of credits or over the monthly
 * spending limit, 4003 3-hour limit), or 0 when start() timed out.
 */
export class LiveAvatarError extends Error {
  constructor(readonly code: number, message: string) {
    super(`talking-avatar: ${message}`);
    this.name = "LiveAvatarError";
  }
}

const CLOSE_REASONS: Record<number, string> = {
  4001: "invalid or missing API key",
  4002: "out of credits, or the monthly spending limit is reached: see Billing in the dashboard",
  4003: "session reached its 3-hour limit",
  1011: "avatar stream lost",
};

interface Socket {
  readonly readyState: number;
  binaryType: string;
  send(data: string | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
}
export type WebSocketClass = new (url: string) => Socket;

type Pending = { resolve: (msg: Record<string, unknown>) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

const USER_AUDIO = 0x80000000; // sample rate + this: the user's voice (pushUserAudio)

/** PCM16 as given (base64, bytes or samples) -> whole samples' bytes, after carry (a byte split off last time); the byte
 * split off this time. */
function pcmBytes(pcm: Int16Array | Uint8Array | ArrayBuffer | string, carry: number | null): [Uint8Array, number | null] {
  let bytes = typeof pcm === "string" ? Uint8Array.from(atob(pcm), (c) => c.charCodeAt(0))
    : pcm instanceof ArrayBuffer ? new Uint8Array(pcm)
      : new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  if (carry !== null) {
    const joined = new Uint8Array(bytes.length + 1);
    joined[0] = carry;
    joined.set(bytes, 1);
    bytes = joined;
  }
  return bytes.length % 2 ? [bytes.subarray(0, -1), bytes[bytes.length - 1]] : [bytes, null];
}

export class LiveAvatar {
  /** Video size in pixels (realX 1.0: 1280x720, portrait 404x720; the older model: 832x468). */
  width = 0;
  height = 0;
  /** "direct" (WebRTC to your page) or "livekit". */
  readonly output: "direct" | "livekit";
  /** False when you play the voice yourself (livekit with publishAudio false): then pass play times to pushAudio. */
  readonly playsVoice: boolean;
  /** True once the session ended. */
  closed = false;
  /** The server takes your user's voice (realX 1.0): see pushUserAudio. */
  listens = false;

  private readonly ws: Socket;
  private readonly sampleRate: number;
  private readonly pending = new Map<string, Pending>();
  private readonly clearing: ((playedMs: number | null) => void)[] = [];
  private readonly listeners = new Map<keyof LiveAvatarEvents, Set<(...args: never[]) => void>>();
  private readonly realx: boolean;
  private carry: number | null = null; // a PCM16 byte split from its pair at the end of the last chunk
  private userCarry: number | null = null; // the same for pushUserAudio
  private nextId = 0;

  /** Opens a session and resolves once the avatar is live (rejects with a LiveAvatarError if it can't start). */
  static start(options: LiveAvatarOptions): Promise<LiveAvatar> {
    const avatar = new LiveAvatar(options);
    return new Promise((resolve, reject) => {
      let error: string | null = null;
      const timeoutMs = options.timeoutMs ?? START_TIMEOUT_MS;
      const timer = setTimeout(() => {
        reject(new LiveAvatarError(0, `the avatar didn't start within ${timeoutMs / 1000} s`));
        avatar.close(); // so it never goes live, and bills, after we gave up
      }, timeoutMs);
      avatar.ws.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        const msg = JSON.parse(event.data);
        if (msg.type === "ready" && !avatar.width) {
          clearTimeout(timer);
          avatar.width = msg.width;
          avatar.height = msg.height;
          avatar.listens = msg.listen === true;
          resolve(avatar);
        } else if (msg.type === "error" && !avatar.width) {
          error = String(msg.message);
        }
      });
      avatar.ws.addEventListener("close", (event) => {
        clearTimeout(timer);
        if (!avatar.width) reject(new LiveAvatarError(event.code, error ?? (CLOSE_REASONS[event.code] || `connection closed (${event.code})`)));
      });
    });
  }

  private constructor(options: LiveAvatarOptions) {
    if (!options.apiKey) throw new LiveAvatarError(4001, "apiKey is required");
    const { model, expressivity, orientation } = options;
    if (model !== undefined && model !== "realx-1.0") {
      throw new Error(`talking-avatar: unknown model "${model}": use "realx-1.0"`);
    }
    if (expressivity !== undefined) {
      if (model !== "realx-1.0") throw new Error('talking-avatar: expressivity needs model "realx-1.0"');
      if (typeof expressivity !== "number" || !(expressivity >= 0 && expressivity <= 1)) {
        throw new Error("talking-avatar: expressivity must be a number from 0 to 1");
      }
    }
    if (orientation !== undefined) {
      if (model !== "realx-1.0") throw new Error('talking-avatar: orientation needs model "realx-1.0"');
      if (orientation !== "landscape" && orientation !== "portrait") {
        throw new Error('talking-avatar: orientation must be "landscape" or "portrait"');
      }
    }
    const Ws = options.WebSocket ?? (globalThis as { WebSocket?: WebSocketClass }).WebSocket;
    if (!Ws) throw new Error("talking-avatar: no WebSocket in this runtime (Node < 22): pass `WebSocket` from the ws package");
    this.sampleRate = options.sampleRate ?? 24000;
    this.realx = model === "realx-1.0";
    this.output = options.livekit ? "livekit" : "direct";
    this.playsVoice = !options.livekit || options.livekit.publishAudio !== false;

    const start: Record<string, unknown> = {
      type: "start",
      apiKey: options.apiKey,
      avatar: options.avatar,
      sampleRate: this.sampleRate,
    };
    if (model !== undefined) start.model = model;
    if (expressivity !== undefined) start.expressivity = expressivity;
    if (orientation !== undefined) start.orientation = orientation;
    if (options.livekit) {
      Object.assign(start, { livekitUrl: options.livekit.url, token: options.livekit.token });
      if (this.playsVoice) start.audio = { publish: true, trackName: options.livekit.audioTrackName ?? "avatar-audio" };
    } else {
      start.output = "direct";
    }

    this.ws = new Ws(options.url ?? DEFAULT_API_URL);
    this.ws.binaryType = "arraybuffer";
    this.ws.addEventListener("open", () => this.ws.send(JSON.stringify(start)));
    this.ws.addEventListener("message", (event) => typeof event.data === "string" && this.receive(JSON.parse(event.data)));
    this.ws.addEventListener("close", (event) => this.ended(event.code, String(event.reason ?? "")));
    this.ws.addEventListener("error", () => {}); // a close follows
  }

  /**
   * Your agent's voice, as it comes from your TTS: PCM16 mono as an Int16Array, raw bytes (Buffer / Uint8Array /
   * ArrayBuffer; chunks may split a sample) or base64 (e.g. OpenAI Realtime audio deltas). It's queued after what's
   * already queued and played in sync with the lips, so don't play it yourself.
   *
   * `playAtMs`: only when you play the voice yourself (playsVoice false), the wall-clock time (ms since epoch) this
   * audio will be heard, sent ~200 ms early.
   */
  pushAudio(pcm: Int16Array | Uint8Array | ArrayBuffer | string, options: { sampleRate?: SampleRate; playAtMs?: number } = {}): void {
    if (this.ws.readyState !== OPEN || !this.width) return; // ended (see the close event) or not started yet
    let bytes: Uint8Array;
    [bytes, this.carry] = pcmBytes(pcm, this.carry);
    this.sendPcm(bytes, options.sampleRate ?? this.sampleRate, 0, options.playAtMs);
  }

  /**
   * realX 1.0 only, optional: your user's voice (their microphone, echo-cancelled), PCM16 mono in the same forms as
   * pushAudio, sent as you capture it. The avatar listens and reacts with natural expressions while they talk, for a
   * fully interactive conversation; without it, it still listens calmly. Never played, never stored: it's only held in
   * memory to animate the avatar in real time. Throws without model "realx-1.0".
   */
  pushUserAudio(pcm: Int16Array | Uint8Array | ArrayBuffer | string, options: { sampleRate?: SampleRate } = {}): void {
    if (!this.realx) throw new Error('talking-avatar: pushUserAudio needs model "realx-1.0"');
    if (this.ws.readyState !== OPEN || !this.listens) return; // ended, not started yet, or a server that doesn't listen
    let bytes: Uint8Array;
    [bytes, this.userCarry] = pcmBytes(pcm, this.userCarry);
    this.sendPcm(bytes, options.sampleRate ?? this.sampleRate, USER_AUDIO);
  }

  /** PCM16 bytes -> binary messages: <float64 play time (0: now)><uint32 sample rate + flag> + samples. */
  private sendPcm(bytes: Uint8Array, rate: number, flag: number, playAtMs?: number): void {
    for (let at = 0; at < bytes.length; at += PIECE_BYTES) {
      const piece = bytes.subarray(at, at + PIECE_BYTES);
      const message = new Uint8Array(12 + piece.length);
      const header = new DataView(message.buffer);
      header.setFloat64(0, playAtMs ? playAtMs + (at / 2 / rate) * 1000 : 0, true);
      header.setUint32(8, rate + flag, true);
      message.set(piece, 12);
      this.ws.send(message);
    }
  }

  /**
   * Barge-in: drops the audio not yet played. Resolves with how many ms of the interrupted response were heard
   * (e.g. to truncate your transcript), or null when you play the voice yourself.
   */
  clear(): Promise<number | null> {
    this.carry = null;
    if (this.ws.readyState !== OPEN) return Promise.resolve(null);
    if (!this.playsVoice) {
      this.ws.send(JSON.stringify({ type: "clear" }));
      return Promise.resolve(null);
    }
    const cleared = new Promise<number | null>((resolve) => this.clearing.push(resolve));
    this.ws.send(JSON.stringify({ type: "clear" }));
    return cleared;
  }

  /**
   * Direct output: your page's route. Pass the request body from LiveAvatarView and return the result as JSON:
   *
   *   app.post("/avatar", async (req, res) => res.json(await avatar.handleView(req.body)))
   *
   * One call for the WebRTC offer, a second one with the browser's answer. Any number of viewers.
   */
  async handleView(body?: ViewRequest | null): Promise<ViewResponse> {
    if (this.output !== "direct") throw new LiveAvatarError(0, "handleView is for direct output (no livekit option)");
    if (body && typeof body.viewId === "string" && typeof body.sdp === "string") {
      await this.request({ type: "view_answer", viewId: body.viewId, sdp: body.sdp });
      return { viewId: body.viewId };
    }
    const offer = await this.request({ type: "view" });
    return { viewId: String(offer.viewId), sdp: String(offer.sdp) };
  }

  on<K extends keyof LiveAvatarEvents>(type: K, listener: LiveAvatarEvents[K]): () => void {
    const set = this.listeners.get(type) ?? new Set();
    this.listeners.set(type, set.add(listener));
    return () => void set.delete(listener);
  }

  /** Ends the session: the avatar stops and billing stops. */
  close(): void {
    if (this.ws.readyState <= OPEN) this.ws.close(1000);
  }

  private emit<K extends keyof LiveAvatarEvents>(type: K, ...args: Parameters<LiveAvatarEvents[K]>): void {
    for (const listener of this.listeners.get(type) ?? []) (listener as (...a: unknown[]) => void)(...args);
  }

  private request(msg: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.ws.readyState !== OPEN || !this.width) return Promise.reject(new LiveAvatarError(0, "session not live"));
    const id = `r${++this.nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.pending.delete(id) && reject(new LiveAvatarError(0, `${msg.type}: no reply`)), REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ ...msg, id }));
    });
  }

  private receive(msg: Record<string, unknown>): void {
    const pending = typeof msg.id === "string" ? this.pending.get(msg.id) : undefined;
    if (pending) {
      this.pending.delete(msg.id as string);
      clearTimeout(pending.timer);
      if (msg.type === "error") pending.reject(new LiveAvatarError(0, String(msg.message)));
      else pending.resolve(msg);
      return;
    }
    if (msg.type === "speech_started") this.emit("speechStarted");
    else if (msg.type === "speech_ended") this.emit("speechEnded", Number(msg.playedMs));
    else if (msg.type === "cleared") this.clearing.shift()?.(Number(msg.playedMs));
    else if (msg.type === "republished") this.emit("republished");
  }

  private ended(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new LiveAvatarError(code, "session ended"));
    }
    this.pending.clear();
    for (const resolve of this.clearing.splice(0)) resolve(null);
    if (this.width) this.emit("close", code, reason || CLOSE_REASONS[code] || "");
  }
}
