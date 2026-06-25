# Audio Strip (Web)

本地 MP4/MP3 → 提取音频 → AAC (ADTS) at -14 LUFS（或其他目标 LUFS）。全程浏览器内处理，文件不上传。

## 运行方式

### 方式 1：本地 HTTP server（推荐，最简单）
```bash
cd ~/.openclaw/workspace/web/audio-strip
python3 -m http.server 8000
# 然后浏览器打开 http://localhost:8000
```

### 方式 2：GitHub Pages
提交到 `gh-pages` 分支后访问 `https://zonmar066-hash.github.io/audio-strip/`

## 浏览器要求

- Chrome 94+ / Edge 94+ / Safari 16.4+（需要 WebCodecs AudioEncoder）
- Firefox 当前不支持（会显示警告）
- 必须 HTTPS 或 localhost（WebCodecs 需 secure context）

## 功能

- 多选 MP4 / MP3
- 提取音频 → 浏览器内解码 (decodeAudioData)
- EBU R128 K-weighting 测响度（双 biquad IIR，按任意采样率计算）
- 4x true-peak 测量（信号峰值保护）
- 增益应用
- 线性插值重采样（任意采样率 → AAC 支持的采样率）
- WebCodecs AudioEncoder 编码 AAC-LC（`mp4a.40.2`）
- 手动 7-byte ADTS 头
- 下载为 `*.aac` 文件到浏览器默认下载目录

## 已知限制

1. 重采样用线性插值（够用，但不是 sinc 高质量）
2. Firefox 不支持（需 Chrome/Edge/Safari）
3. 大文件（>200MB）可能在 Safari 失败
4. 单声道 ≤6（受 AAC 限制）

## 文件

- `index.html` — UI
- `main.js` — 核心逻辑（解码、测响度、增益、编码、下载）
