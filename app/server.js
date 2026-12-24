'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const DEFAULT_AVATAR = 'model014';
const COZE_USER_ID = 'liveavatar_desktop_user';
const SENTENCE_PUNCT = '。.？?．';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.tar': 'application/x-tar',
  '.txt': 'text/plain; charset=utf-8',
};

// ---------------------------------------------------------------- 设置存储

const COZE_API_BASE = 'https://api.coze.cn';
const MAAS_REGION = 'cn-beijing';
const ASR_MODEL = 'qwen-audio-3.1-asr-flash';
const TTS_MODEL = 'qwen-audio-3.1-tts-flash';

function asrEndpoint(workspaceId) {
  return `https://${workspaceId}.${MAAS_REGION}.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation`;
}

function ttsWsUrl(workspaceId) {
  return `wss://${workspaceId}.${MAAS_REGION}.maas.aliyuncs.com/api-ws/v1/inference`;
}

function emptySettings() {
  return {
    avatar: '',
    coze: {
      token: '',
      bot_id: '',
    },
    speech: {
      api_key: '',
      workspace_id: '',
      voice: '',
    },
  };
}

// 仅开发环境读取本地默认值（.dev-settings.json 不参与打包），打包后一律为空
function loadDevDefaults() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '.dev-settings.json'), 'utf8'));
  } catch {
    return {};
  }
}

function defaultSettings(packaged) {
  if (packaged) return emptySettings();
  const env = process.env;
  const dev = loadDevDefaults();
  const devCoze = dev.coze || {};
  const devSpeech = dev.speech || {};
  return {
    avatar: dev.avatar || '',
    coze: {
      token: env.COZE_TOKEN || '',
      bot_id: env.COZE_BOT_ID || devCoze.bot_id || '',
    },
    speech: {
      api_key: env.ALIYUN_TTS_API_KEY || '',
      workspace_id: env.ALIYUN_WORKSPACE_ID || devSpeech.workspace_id || '',
      voice: env.ALIYUN_TTS_VOICE || devSpeech.voice || '',
    },
  };
}

function mergeSettings(base, saved) {
  const out = {
    avatar: typeof (saved && saved.avatar) === 'string' ? saved.avatar : base.avatar,
  };
  for (const section of ['coze', 'speech']) {
    out[section] = { ...base[section], ...((saved && saved[section]) || {}) };
    for (const key of Object.keys(out[section])) {
      if (typeof out[section][key] !== 'string') out[section][key] = String(out[section][key] ?? '');
    }
  }
  return out;
}

function createSettingsStore(settingsPath, packaged) {
  const defaults = defaultSettings(packaged);
  let cached = null;

  const load = () => {
    if (cached) return cached;
    let saved = null;
    try {
      saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    } catch {
      saved = null;
    }
    cached = mergeSettings(defaults, saved);
    return cached;
  };

  const save = (next) => {
    cached = mergeSettings(defaults, next);
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(cached, null, 2), 'utf8');
    return cached;
  };

  return { load, save };
}

// ---------------------------------------------------------------- 文本分句 / TTS 工具

class SentenceSplitter {
  constructor() {
    this.buf = '';
  }

  _protected(index) {
    const ch = this.buf[index];
    if (ch !== '.' && ch !== '．') return false;
    const nxt = this.buf[index + 1] || '';
    if (nxt) {
      if (/[0-9]/.test(nxt)) return true;
      if (nxt === '.' || nxt === '．') return true;
      if (/[a-zA-Z]/.test(nxt) || /[\u0400-\u04ff]/.test(nxt)) return true;
    } else {
      const prev = this.buf[index - 1] || '';
      if (/[0-9]/.test(prev) || /[A-Z]/.test(prev)) return true;
    }
    let cursor = index - 1;
    while (cursor >= 0 && /[a-zA-Z\u0400-\u04ff]/.test(this.buf[cursor])) cursor -= 1;
    const token = this.buf.slice(cursor + 1, index);
    return token.length === 1 && /[A-Z]/.test(token);
  }

  push(text) {
    this.buf += text;
    const segments = [];
    let start = 0;
    for (let i = 0; i < this.buf.length; i += 1) {
      if (SENTENCE_PUNCT.includes(this.buf[i]) && !this._protected(i)) {
        const segment = this.buf.slice(start, i + 1).trim();
        if (segment) segments.push(segment);
        start = i + 1;
      }
    }
    this.buf = this.buf.slice(start);
    return segments;
  }

  flush() {
    const tail = this.buf.trim();
    this.buf = '';
    return tail;
  }
}

function ensurePunctuation(text) {
  const value = (text || '').trim();
  if (!value) return value;
  const last = value[value.length - 1];
  if ('。.！!？?；;，,、：:…~～'.includes(last)) return value;
  return /[\u4e00-\u9fff]/.test(last) ? `${value}。` : `${value}.`;
}

class TtsClient {
  constructor({ wsUrl, apiKey, model, voice, onAudio }) {
    this.wsUrl = wsUrl;
    this.apiKey = apiKey;
    this.model = model;
    this.voice = voice;
    this.onAudio = onAudio;
    this.taskId = crypto.randomUUID().replace(/-/g, '');
    this.ws = null;
    this.closed = false;
    this.finished = false;
    this.started = false;
    this.startedResolve = null;
    this.startedReject = null;
    this.doneResolve = null;
    this.doneReject = null;
    this.failure = null;
    this.connectFail = null;
    this.startedPromise = new Promise((resolve, reject) => {
      this.startedResolve = resolve;
      this.startedReject = reject;
    });
    this.donePromise = new Promise((resolve, reject) => {
      this.doneResolve = resolve;
      this.doneReject = reject;
    });
    // 避免未等待时出现 unhandledRejection
    this.startedPromise.catch(() => {});
    this.donePromise.catch(() => {});
  }

  _send(action, payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        header: { action, task_id: this.taskId, streaming: 'duplex' },
        payload,
      }),
    );
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      this.connectFail = fail;
      try {
        this.ws = new WebSocket(this.wsUrl, {
          headers: { Authorization: `Bearer ${this.apiKey}` },
          handshakeTimeout: 15000,
          maxPayload: 16 * 1024 * 1024,
        });
      } catch (error) {
        fail(error);
        return;
      }
      this.ws.on('open', () => {
        this._send('run-task', {
          task_group: 'audio',
          task: 'tts',
          function: 'SpeechSynthesizer',
          model: this.model,
          input: {},
          parameters: {
            text_type: 'PlainText',
            voice: this.voice,
            format: 'pcm',
            sample_rate: 16000,
          },
        });
      });
      this.ws.on('message', (data, isBinary) => {
        if (isBinary) {
          if (!this.closed && this.onAudio) this.onAudio(Buffer.from(data));
          return;
        }
        let event;
        try {
          event = JSON.parse(data.toString('utf8'));
        } catch {
          return;
        }
        const header = event.header || {};
        const name = header.event;
        if (name === 'task-started') {
          this.started = true;
          if (!settled) {
            settled = true;
            this.startedResolve();
            resolve();
          }
          return;
        }
        if (name === 'task-failed') {
          const error = new Error(
            `TTS 任务失败：${header.error_code || ''} ${header.error_message || ''}`.trim(),
          );
          this.failure = error;
          if (!settled) fail(error);
          else if (!this.finished) {
            this.finished = true;
            this.doneReject(error);
          }
          return;
        }
        if (name === 'task-finished') {
          if (!this.finished) {
            this.finished = true;
            this.doneResolve();
          }
        }
      });
      this.ws.on('error', (error) => {
        this.failure = error;
        if (!settled) fail(error);
        else if (!this.finished) {
          this.finished = true;
          this.doneReject(error);
        }
      });
      this.ws.on('close', () => {
        if (this.closed) return;
        if (!settled) fail(new Error('TTS 连接已关闭'));
        else if (!this.finished) {
          this.finished = true;
          this.doneReject(this.failure || new Error('TTS 连接已关闭'));
        }
      });
    });
  }

  append(text) {
    this._send('continue-task', { input: { text } });
  }

  complete() {
    this._send('finish-task', { input: {} });
  }

  waitAudioDone(timeoutMs = 180000) {
    return Promise.race([
      this.donePromise,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('TTS 等待音频超时')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  close() {
    this.closed = true;
    if (this.connectFail) {
      try {
        this.connectFail(new Error('TTS 已关闭'));
      } catch {
        /* ignore */
      }
    }
    if (this.ws) {
      try {
        this.ws.terminate();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    if (!this.finished) {
      this.finished = true;
      this.doneResolve();
    }
  }
}

// ---------------------------------------------------------------- 会话与对话管线

class ChatRunner {
  constructor({ sessionId, text, settings, emit }) {
    this.sessionId = sessionId;
    this.text = text;
    this.settings = settings;
    this.emit = emit;
    this.cancelled = false;
    this.abortController = null;
    this.tts = null;
    this.sessions = null;
  }

  start() {
    this._run().catch((error) => {
      if (!this.cancelled) this.emit({ type: 'error', msg: String(error && error.message ? error.message : error) });
    }).finally(() => {
      if (this.tts) {
        try {
          this.tts.close();
        } catch {
          /* ignore */
        }
      }
      this._clear();
      this.emit(null);
    });
  }

  _clear() {
    if (!this.sessions) return;
    const state = this.sessions.get(this.sessionId);
    if (state && state.runner === this) state.runner = null;
  }

  cancel() {
    if (this.cancelled) return;
    this.cancelled = true;
    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch {
        /* ignore */
      }
    }
    if (this.tts) {
      try {
        this.tts.close();
      } catch {
        /* ignore */
      }
    }
  }

  async _run() {
    const { settings, emit } = this;
    const state = this.sessions.get(this.sessionId) || { conversationId: null, runner: null };
    this.sessions.set(this.sessionId, state);

    const coze = settings.coze;
    const speech = settings.speech;
    if (!coze.token) throw new Error('未配置 Coze Token，请在设置中填写');
    if (!coze.bot_id) throw new Error('未配置 Coze Bot ID，请在设置中填写');
    if (!speech.api_key) throw new Error('未配置语音 API Key，请在设置中填写');
    if (!speech.workspace_id) throw new Error('未配置 Workspace ID，请在设置中填写');
    if (!speech.voice) throw new Error('未配置音色 Voice，请在设置中填写');

    const tts = new TtsClient({
      wsUrl: ttsWsUrl(speech.workspace_id),
      apiKey: speech.api_key,
      model: TTS_MODEL,
      voice: speech.voice,
      onAudio: (pcm) => {
        if (this.cancelled) return;
        emit({ type: 'audio', pcm: pcm.toString('base64') });
      },
    });
    this.tts = tts;
    const connectPromise = tts.connect();
    // 先挂一个空 catch，避免 TTS 建连失败时在 await 之前触发未处理拒绝导致进程退出
    connectPromise.catch(() => {});

    const base = COZE_API_BASE;
    let url = `${base}/v3/chat`;
    if (state.conversationId) url += `?conversation_id=${encodeURIComponent(state.conversationId)}`;

    this.abortController = new AbortController();
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${coze.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        bot_id: coze.bot_id,
        user_id: COZE_USER_ID,
        stream: true,
        auto_save_history: true,
        additional_messages: [{ role: 'user', content: this.text, content_type: 'text' }],
      }),
      signal: this.abortController.signal,
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Coze HTTP ${response.status}：${body.slice(0, 300)}`);
    }
    await connectPromise;
    if (this.cancelled) return;

    const splitter = new SentenceSplitter();
    let currentEvent = null;
    let failure = null;
    let hasText = false;
    let done = false;
    let buffer = '';
    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    const handleLine = async (rawLine) => {
      const line = rawLine.replace(/\r$/, '').trim();
      if (!line) return;
      if (line.startsWith('{')) {
        let payload = null;
        try {
          payload = JSON.parse(line);
        } catch {
          payload = null;
        }
        if (payload && payload.code) {
          throw new Error(`Coze 对话失败：${payload.code} ${payload.msg || ''}`);
        }
        return;
      }
      if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
        return;
      }
      if (!line.startsWith('data:')) return;
      const dataStr = line.slice(5).trim();
      if (dataStr === '[DONE]') {
        done = true;
        return;
      }
      let data;
      try {
        data = JSON.parse(dataStr);
      } catch {
        return;
      }
      if (currentEvent === 'conversation.chat.created') {
        if (data.conversation_id && !state.conversationId) state.conversationId = data.conversation_id;
      } else if (currentEvent === 'conversation.message.delta') {
        if (data.type === 'answer' && (data.content_type || 'text') === 'text') {
          const content = data.content || '';
          if (content) {
            emit({ type: 'delta', content });
            for (const segment of splitter.push(content)) {
              if (this.cancelled) return;
              tts.append(ensurePunctuation(segment));
              hasText = true;
            }
          }
        }
      } else if (currentEvent === 'conversation.chat.failed') {
        failure = data.last_error || data;
      } else if (currentEvent === 'conversation.chat.completed') {
        const lastError = data.last_error;
        if (data.status === 'failed' || (lastError && lastError.code !== 0)) {
          failure = lastError || data;
        }
      }
    };

    while (!done) {
      if (this.cancelled) return;
      const { value, done: streamDone } = await reader.read();
      if (streamDone) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        await handleLine(line);
        if (done || this.cancelled) break;
      }
    }
    if (this.cancelled) return;
    if (failure) throw new Error(`Coze 对话失败：${JSON.stringify(failure)}`);
    const tail = splitter.flush();
    if (tail) {
      tts.append(ensurePunctuation(tail));
      hasText = true;
    }
    if (!hasText) throw new Error('模型没有返回任何文本');
    tts.complete();
    await tts.waitAudioDone();
    if (!this.cancelled) emit({ type: 'done' });
  }
}

// ---------------------------------------------------------------- ASR

function extractAudioPart(body, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!match) return body;
  const boundary = `--${(match[1] || match[2] || '').trim()}`;
  const start = body.indexOf(Buffer.from(boundary));
  if (start < 0) return body;
  const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), start + boundary.length);
  if (headerEnd < 0) return body;
  const contentStart = headerEnd + 4;
  const nextBoundary = body.indexOf(Buffer.from(`\r\n${boundary}`), contentStart);
  if (nextBoundary < 0) return body.slice(contentStart);
  return body.slice(contentStart, nextBoundary);
}

async function recognizeAsr(audio, settings) {
  const speech = settings.speech;
  if (!speech.api_key) throw new Error('未配置语音 API Key，请在设置中填写');
  if (!speech.workspace_id) throw new Error('未配置 Workspace ID，请在设置中填写');
  const endpoint = asrEndpoint(speech.workspace_id);
  const dataUri = `data:audio/wav;base64,${audio.toString('base64')}`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${speech.api_key}`,
      'Content-Type': 'application/json',
      'X-DashScope-SSE': 'disable',
    },
    body: JSON.stringify({
      model: ASR_MODEL,
      input: {
        messages: [
          {
            role: 'user',
            content: [{ type: 'input_audio', input_audio: { data: dataUri } }],
          },
        ],
      },
      parameters: { format: 'wav', sample_rate: '16000' },
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) {
    const text = await response.text();
    // 音频里没有有效语音属于正常空结果，交给前端提示重说
    if (text.includes('ASR_RESPONSE_HAVE_NO_WORDS')) return '';
    throw new Error(`ASR HTTP ${response.status}：${text.slice(0, 500)}`);
  }
  const result = await response.json();
  const output = result.output || {};
  const text = output.text || (output.sentence && output.sentence.text) || '';
  return String(text).trim();
}

// ---------------------------------------------------------------- HTTP 服务

function createServer({ webRoot, appDir, settingsPath, packaged = false }) {
  const settingsStore = createSettingsStore(settingsPath, packaged);
  const sessions = new Map();

  const sendJson = (res, status, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    });
    res.end(body);
  };

  const sendFile = (req, res, filePath) => {
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    if (!stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': ext === '.html' || ['.js', '.mjs', '.css'].includes(ext) ? 'no-cache' : 'public, max-age=3600',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
    };
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!match) {
        res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      let start = match[1] === '' ? null : Number(match[1]);
      let end = match[2] === '' ? null : Number(match[2]);
      if (start === null && end === null) {
        res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      if (start === null) {
        start = Math.max(0, stat.size - end);
        end = stat.size - 1;
      } else if (end === null || end >= stat.size) {
        end = stat.size - 1;
      }
      if (start > end || start >= stat.size) {
        res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': end - start + 1,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  };

  const resolveSafe = (base, relative) => {
    const target = path.resolve(base, `.${path.sep}${relative}`);
    const root = path.resolve(base) + path.sep;
    if (!target.startsWith(root) && target !== path.resolve(base)) return null;
    return target;
  };

  const assetsRoot = path.join(webRoot, 'assets');
  const modelsRoot = path.join(webRoot, 'models');

  // 扫描 assets 下同时具备 meta.json 与同名模型文件的数字人目录
  const listAvatars = () => {
    let entries = [];
    try {
      entries = fs.readdirSync(assetsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((id) => {
        try {
          return (
            fs.statSync(path.join(assetsRoot, id, 'meta.json')).isFile() &&
            fs.statSync(path.join(modelsRoot, `${id}.onnx`)).isFile()
          );
        } catch {
          return false;
        }
      })
      .sort((a, b) => a.localeCompare(b))
      .map((id) => ({ id, name: id }));
  };

  const resolveAvatar = (requested) => {
    const ids = listAvatars().map((item) => item.id);
    if (requested && ids.includes(requested)) return requested;
    const saved = settingsStore.load().avatar;
    if (saved && ids.includes(saved)) return saved;
    if (ids.includes(DEFAULT_AVATAR)) return DEFAULT_AVATAR;
    return ids[0] || '';
  };

  const avatarConfig = (avatarId) => {
    const id = avatarId || resolveAvatar();
    if (!id) throw new Error('未找到可用数字人');
    const assetDir = path.join(assetsRoot, id);
    const meta = JSON.parse(fs.readFileSync(path.join(assetDir, 'meta.json'), 'utf8'));
    return {
      avatar: id,
      name: id,
      background: '',
      logo: '',
      meta,
      models: {
        feather: '/models/live_hubert.onnx',
        visual: `/models/${id}.onnx`,
      },
      media: {
        loop: `/assets/${id}/loop.mp4`,
        faces: `/assets/${id}/faces`,
        mask: meta.mask ? `/assets/${id}/${meta.mask}` : null,
        patch_alpha: meta.patch_alpha ? `/assets/${id}/${meta.patch_alpha}` : null,
        vad: '/vad/silero_vad.onnx',
      },
      ort: {
        script: '/vendor/ort/ort.webgpu.min.js',
        wasm: '/vendor/ort/',
        vad_wasm: '/vad/',
      },
      audio: {},
    };
  };

  const readBody = (req, limit = 32 * 1024 * 1024) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > limit) {
          reject(new Error('请求体过大'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });

  const getSession = (sessionId) => {
    if (!sessions.has(sessionId)) sessions.set(sessionId, { conversationId: null, runner: null });
    return sessions.get(sessionId);
  };

  const handleChat = async (req, res) => {
    let payload;
    try {
      payload = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    } catch {
      sendJson(res, 400, { error: '请求格式错误' });
      return;
    }
    const text = String(payload.text || '').trim();
    if (!text) {
      sendJson(res, 400, { error: '内容为空' });
      return;
    }
    const sessionId = String(payload.sessionid || crypto.randomUUID());
    const state = getSession(sessionId);
    if (state.runner) state.runner.cancel();

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    });
    res.write(`data: ${JSON.stringify({ type: 'session', sessionid: sessionId })}\n\n`);

    let finished = false;
    let keepAlive = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (keepAlive) clearInterval(keepAlive);
      if (!res.writableEnded) res.end();
    };
    const emit = (event) => {
      if (finished || res.writableEnded) return;
      if (event === null) {
        finish();
        return;
      }
      res.write(`data: ${JSON.stringify(event)}\n\n`);
      if (event.type === 'done' || event.type === 'error') finish();
    };

    const runner = new ChatRunner({
      sessionId,
      text,
      settings: settingsStore.load(),
      emit,
    });
    runner.sessions = sessions;
    state.runner = runner;
    keepAlive = setInterval(() => {
      if (!finished && !res.writableEnded) res.write(': keep-alive\n\n');
    }, 15000);
    keepAlive.unref?.();
    res.on('close', () => {
      if (!finished) runner.cancel();
    });
    runner.start();
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        sendFile(req, res, path.join(appDir, 'renderer', 'index.html'));
        return;
      }
      if (req.method === 'GET' && pathname === '/desktop.css') {
        sendFile(req, res, path.join(appDir, 'renderer', 'desktop.css'));
        return;
      }
      if (req.method === 'GET' && pathname === '/desktop.js') {
        sendFile(req, res, path.join(appDir, 'renderer', 'desktop.js'));
        return;
      }

      if (pathname === '/api/config' && req.method === 'GET') {
        try {
          const requested = url.searchParams.get('avatar');
          sendJson(res, 200, avatarConfig(requested || resolveAvatar()));
        } catch (error) {
          sendJson(res, 404, { error: `未知数字人：${error.message}` });
        }
        return;
      }
      if (pathname === '/api/health' && req.method === 'GET') {
        const avatars = {};
        for (const item of listAvatars()) avatars[item.id] = { ready: true };
        sendJson(res, 200, { ok: true, default: resolveAvatar(), avatars });
        return;
      }
      if (pathname === '/api/avatars' && req.method === 'GET') {
        sendJson(res, 200, { default: resolveAvatar(), avatars: listAvatars() });
        return;
      }
      if (pathname === '/api/asr' && req.method === 'POST') {
        try {
          const body = await readBody(req);
          const audio = extractAudioPart(body, req.headers['content-type']);
          if (!audio || !audio.length) {
            sendJson(res, 400, { error: '没有收到音频' });
            return;
          }
          const text = await recognizeAsr(audio, settingsStore.load());
          sendJson(res, 200, { text, empty: !text.trim() });
        } catch (error) {
          sendJson(res, 502, { error: String(error && error.message ? error.message : error) });
        }
        return;
      }
      if (pathname === '/api/chat' && req.method === 'POST') {
        await handleChat(req, res);
        return;
      }
      if (pathname === '/api/interrupt' && req.method === 'POST') {
        let payload = {};
        try {
          payload = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        } catch {
          payload = {};
        }
        const state = sessions.get(String(payload.sessionid || ''));
        if (state && state.runner) state.runner.cancel();
        sendJson(res, 200, { ok: true });
        return;
      }
      if (pathname === '/api/reset' && req.method === 'POST') {
        let payload = {};
        try {
          payload = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        } catch {
          payload = {};
        }
        const state = sessions.get(String(payload.sessionid || ''));
        if (state) state.conversationId = null;
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }

      let filePath = null;
      if (pathname.startsWith('/assets/')) {
        filePath = resolveSafe(path.join(webRoot, 'assets'), pathname.slice('/assets/'.length));
      } else if (pathname.startsWith('/models/')) {
        filePath = resolveSafe(path.join(webRoot, 'models'), pathname.slice('/models/'.length));
      } else if (pathname.startsWith('/vendor/')) {
        filePath = resolveSafe(path.join(webRoot, 'client', 'vendor'), pathname.slice('/vendor/'.length));
      } else if (pathname.startsWith('/vad/')) {
        filePath = resolveSafe(path.join(webRoot, 'client', 'vad'), pathname.slice('/vad/'.length));
      } else {
        filePath = resolveSafe(path.join(webRoot, 'client'), pathname.replace(/^\/+/, ''));
      }
      if (!filePath) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      sendFile(req, res, filePath);
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { error: String(error && error.message ? error.message : error) });
      else if (!res.writableEnded) res.end();
    }
  });

  return {
    server,
    settingsStore,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const address = server.address();
          resolve(address.port);
        });
      }),
    close: () => {
      for (const state of sessions.values()) {
        if (state.runner) state.runner.cancel();
      }
      server.close();
    },
  };
}

module.exports = { createServer, DEFAULT_AVATAR };
