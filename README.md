# LiveAvatar Web

# 让您的网页服务轻松接入实时互动数字人
基于C++引擎开发，游览器webgpu或WASM模式推理，模型跑在客户端上，服务器与客户端都不需要显卡，随便一块cpu就可以。PC端现代浏览器运行流畅，口型良好

## 👌 零显卡-响应快-高并发-低成本
## 🎉 用于Ai客服、Ai培训、Ai教师、虚拟面试、微课制作、Ai员工、追忆亲人、真人桌宠陪伴

## Update Log

2026-12-24: 真人桌宠程序开源 

2026-12-03: 新的smoothBbox方法，面部更稳定 

2026-11-26: 新增 sdk/iframe 嵌入方式，其他网站可以直接挂一个透明数字人（见下文「嵌入其他网站」）

2026-11-23: demo上线了透明背景功能，右上角可提交新背景图，demo：https://liveavatar.daihuajun.cn


## 效果预览

<p align="center">
  <img src="assets/media/home.jpg" width="32%" />
  <img src="assets/media/home-1.jpg" width="32%" />
  <img src="assets/media/furvibe-2.jpg" width="32%" />
</p>


## 目录

```
client/          前端：WebGPU 推理 worker + 音频时钟渲染 + WebGL 抠像合成
server/          后端：Flask，只做 ASR / 对话 / TTS（app.py, chat.py, asr.py, key.py）
models/          live_hubert.onnx、<形象>.onnx（视觉模型与数字人同名）
assets/<形象>/   loop.mp4、mask.mp4、faces/*.webp、meta.json
app/             Windows 桌面客户端（Electron）
```


## 运行

```
pip install -r requirements.txt
python server/app.py            
访问：http://127.0.0.1:7861/
```

当前后端接入了coze agent，百炼asr(qwenqwen-audio-3.1-asr-flash)，百炼tts(qwen-audio-3.1-tts-flash)，需要自行开通key。您也可以自行二次开发接入其他agent和语音模型
凭据在 `server/key.py` 或环境变量读（`COZE_TOKEN`、`COZE_BOT_ID`、`ALIYUN_TTS_API_KEY`、`ALIYUN_TTS_VOICE`）。

demo：https://liveavatar.daihuajun.cn

调试后端：`?ep=webgpu` 强制 WebGPU、`?ep=wasm` 强制 wasm。


## Windows 桌面客户端（app）
免安装版下载：https://pan.quark.cn/s/db71f98e4de2 内置了两个角色
## 注意：本项目所有公共数字形象均仅能用于个人研究、学习、娱乐、演示。不得商用！
## 如果想定制自己的真人桌宠(仅大头)，看文末。商用不受大头限制

<p align="center">
  <img src="assets/media/app-1.jpg" width="49%" />
  <img src="assets/media/app-2.jpg" width="49%" />
</p>

`app/` 是基于 Electron 的 Windows 桌面客户端源码，把数字人作为透明、无边框、始终置顶的悬浮窗口运行在桌面上，内置 Node 后端，无需另外启动 Python 服务。

- 默认窗口 512×512，透明背景，人物自适应留空；拖动窗口移动，双击数字人打断播报
- 自动扫描 `app/resources/web/assets/` 下同时具备 `meta.json` 和 `models/<id>.onnx` 的数字人目录，可在设置中切换
- 麦克风常开，内置 Silero VAD 人声检测与断句，自动 ASR → Coze Agent → TTS 流式播报
- 底部交互栏在鼠标移出窗口时自动隐藏，鼠标移入时显示；字幕气泡在交互栏隐藏时贴近窗口底部
- 右上角设置入口可填写 Coze（Token、Bot ID）和 阿里百炼ASR/TTS（API Key、Workspace ID、Voice）注意tts用的是qwen-audio-3.1-tts-flash，配置保存在用户目录 `settings.json`
- coze和百炼都有免费体验额度，大家自行扒拉

### 开发运行

```bash
cd app
npm install
# 准备运行资源：从免安装版提取 assets、client、models复制到 app/resources/web 下
npm start
```

### 打包 Windows 应用

```bash
cd app
npm install
npm run build
```

产物输出到 `app/dist/`：`LiveAvatar-<version>-win-x64.zip`（免安装压缩包，解压后运行 `LiveAvatar.exe`）以及 `win-unpacked/` 目录。`app/resources/web` 会通过 `extraResources` 一起打包，不进入 asar。


## 嵌入其他网站（iframe）

其他网站想挂一个数字人，用 iframe 方式即可，模型、素材、抠像蒙版与网页 demo 完全共用。嵌入方不需要配 COOP/COEP，也不用把自己的域名加进 OSS 的 CORS 白名单——所有请求都发生在 iframe 自己的源里。

相关文件：

```
client/liveavatar.js     宿主侧 SDK：创建 iframe、转发指令、抛出事件
client/embed.html        iframe 页面，默认全透明，只有数字人
client/embed.js          iframe 内 postMessage 桥接
client/player.js         播放核心：素材循环 + 蒙版合成 + 音频时钟 + 口型贴片
client/embed-demo.html   接入示例页（Ctrl+Alt+T 唤出测试面板）
```

### 用法

```html
<script src="https://<host>/liveavatar.js"></script>
<div id="host"></div>
<script>
  const avatar = LiveAvatar.mount('#host', { width: 360, height: 640 });
  await avatar.ready;                                    // 模型会话就绪
  avatar.speak({ pcm: int16Array, sampleRate: 16000 });  // 流式 PCM
</script>
```

`width / height` 是外框尺寸，内部按 9:16 等比缩放，多余区域保持透明，背景图、文字可以直接垫在 iframe 下面。

### 接口

| 接口 | 说明 |
| --- | --- |
| `await avatar.ready` | 模型会话就绪；在此之前调用的 `speak` 会排队 |
| `speak({ pcm, sampleRate })` | 流式 PCM，`Int16Array`，非 16 kHz 会内部重采样 |
| `speak({ audio })` | 整段音频，`ArrayBuffer` / `Blob` / `File`（wav、mp3 等） |
| `speak({ ..., replace: true })` | 打断当前播报，换成新内容 |
| `interrupt()` | 立即停止 |
| `setBackground({ kind: 'none' })` | 透明（默认） |
| `setBackground({ kind: 'color', value: '#0b0d12' })` | 纯色背景 |
| `setBackground({ kind: 'image', image, mime })` | 图片背景，`ArrayBuffer` / `Blob` |
| `setSize(width, height)` | 调整外框尺寸 |
| `destroy()` | 销毁实例并移除 iframe |

多次 `speak` 默认**连续接播**：前一段没播完就接在后面，口型不会断开。只有 `replace: true` 或 `interrupt()` 才打断——什么时候打断交给宿主业务判断（比如用户插话）。

### 事件

| 事件 | 时机 |
| --- | --- |
| `progress` | 加载进度，`{ phase, ratio }` |
| `ready` | 就绪，`{ provider }`（`webgpu` / `wasm`） |
| `start` | 一段播报开始出声 |
| `end` | 播报结束，`{ reason: 'drained' \| 'interrupt' }` |
| `error` | 失败，`{ message, fatal }` |
| `debug-toggle` | iframe 内按下 Ctrl+Alt+T，可用于打开宿主自己的调试面板 |

```js
avatar.on('end', ({ reason }) => console.log('播报结束', reason));
```

### 注意

- **一页只挂一个实例**：每个实例都会加载一份模型会话，多个实例会重复下载并争抢 GPU。
- **音频和图片请传二进制，不要传 URL**：跨源 CSS 背景会被 COEP 拦掉，音频 URL 还需要宿主自己开 CORS。
- 默认没有界面；`embed-demo.html` 的测试面板用 `Ctrl+Alt+T` 显示。
- 自动播放：SDK 已给 iframe 加 `allow="autoplay"`；若浏览器仍拦截，会通过 `error` 事件提示，引导用户先点一下页面即可。



## 实测（i5-12490）

| 后端 | 每帧耗时 | 25 fps |
| --- | --- | --- |
| WebGPU | 17.5 ms（首帧 126 ms 用于编译管线，已用预热规避） | 有余量 |
| wasm（SIMD，4 线程） | 43 ms | 略超预算，会掉帧 |


## 数字形象模型限制

- 项目所用数字人形象所有权归属本作者，仅可用于研究、学习、演示，不可直接商用
- demo里的透明及可更换背景功能为商用版
- 如需商用版或训练自己的数字人形象，请联系：vx( tigerhe6866 )
