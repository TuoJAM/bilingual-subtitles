# 双语字幕（YouTube / Netflix）

一个 Chrome 扩展：在 YouTube 和 Netflix 视频上同时显示**原文字幕 + 译文**。

适合边看边学语言：平时只看原文，听不懂时抬头看一眼译文（「译文在顶部、原文在底部」布局，默认就是这个）。

## 安装

**推荐：**在 [Chrome 应用商店](https://chromewebstore.google.com/detail/enndohciaogjmlnmdeofpgdolcagjlfk) 点一下安装，然后刷新已经打开的视频页。

从源码安装：

1. 下载代码：`git clone https://github.com/TuoJAM/bilingual-subtitles.git`，或在 GitHub 页面点 Code → Download ZIP 并解压
2. 打开 `chrome://extensions`
3. 右上角打开「开发者模式」
4. 点「加载已解压的扩展程序」，选择这个项目的文件夹
5. 已经打开的 YouTube / Netflix 页面刷新一下

改了代码后，在 `chrome://extensions` 里点这个扩展的刷新按钮，再刷新视频页。

## 使用

- **YouTube**：打开视频即可。插件会自动打开 CC 字幕、拿到整条字幕，提前翻译好，然后用自己的样式显示；点播放器的 CC 按钮可以关掉。自动生成的字幕（逐词滚动的那种）会先合成完整的句子再翻译。广告期间不显示。
- **Netflix**：在播放器的字幕菜单里先选**原文字幕**（比如 English）。插件会隐藏 Netflix 自己的字幕，改为显示双语；能拿到整集字幕文件时会提前全部翻译，拿不到时逐句实时翻译。

点工具栏图标打开设置，顶部会显示当前页面的状态（拿到了几条字幕、翻译了多少、出错原因）。

## 设置

| 设置 | 选项 |
| --- | --- |
| 字幕内容 | 双语 / 仅原文 / 仅译文 |
| 双语位置 | 译文在顶部·原文在底部（默认）、原文在顶部·译文在底部、都在底部·原文在上、都在底部·译文在上 |
| 翻译成 | 简体中文、繁體中文、English、日本語、한국어 等 |
| 样式 | 字号 60%–180%、译文颜色、黑色底框开关 |
| 翻译引擎 | Google 免费（默认，不用配置）/ AI 大模型 |

AI 大模型支持 Claude、DeepSeek，以及任何 OpenAI 兼容接口（填接口地址和模型名）。字幕按 40 行一批连同上下文发给模型，译文更通顺、人名代词更一致。Claude 默认模型 `claude-opus-5-5`，可以在「模型」里改成别的。API Key 只存在本机浏览器里。AI 出错时那一批会自动改用 Google，并在状态栏提示。

## 注意

- **和沉浸式翻译同时开会叠两层字幕。**用这个插件时，请在沉浸式翻译里关掉 YouTube / Netflix 的视频字幕翻译。
- 视频本身没有字幕（连自动生成的都没有）就没法翻译。
- YouTube 在真实页面上测过；Netflix 目前只做过模拟测试，还没在真实播放页上验证，遇到问题欢迎提 issue。
- Netflix 的图片字幕（部分日文/中文字幕是图片）读不到文字，无法翻译。

## 结构

```
manifest.json
src/inject.js      页面主世界：截获 YouTube /api/timedtext 响应、Netflix 字幕清单和当前字幕轨
src/content.js     隔离世界：字幕层渲染、与视频同步、翻译调度（预翻译未来 10 分钟）
src/parsers.js     json3 / WebVTT / TTML(DFXP、IMSC) / YouTube XML 解析，自动字幕合句
src/background.js  翻译引擎（Google、Claude、OpenAI 兼容）和 Netflix 字幕下载
src/shared.js      默认设置、语言列表
popup/             设置面板
tools/make-icons.mjs   生成图标
tools/ego-harness.mjs  在 ego lite 浏览器里不加载扩展、直接把脚本注入真实页面做测试
```

## 隐私

没有服务器，没有统计代码。字幕文本只发给你选的翻译服务。详见 [隐私政策](store/privacy-policy.html)。

## 许可证

[MIT](LICENSE)
