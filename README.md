# 像素图像工具

两个中文工具通过重排像素，让原图逐渐呈现目标图的轮廓。

## 像素重排

- **Windows 应用版**。从 Releases 下载 `pixel-rearrange-windows.zip`，解压后运行「像素重排.exe」。选择目标图后，还可以用「画图」模式让笔迹向目标图重排。[Windows 下载](https://github.com/Foyos/pixel-image-tools/releases/latest)
- **离线网页版**。下载「像素重排.html」，用支持 WebGL2 的 Edge 或 Chrome 打开。分别选择源图和目标图，调整裁剪与对齐，然后开始重排。[单文件网页源码](pixel-rearrange/像素重排.html)
- 两版都支持拖动播放进度、调节播放速度和保存 GIF。[完整使用说明](pixel-rearrange/使用说明.txt)

Windows 源码位于 `pixel-rearrange/native`。在该目录使用 Rust 1.90.0 和对应的 Windows 工具链运行 `cargo +1.90.0 build --release --locked`。Cargo 生成的可执行文件名为 `obamify.exe`。

离线网页版源码位于 `pixel-rearrange/web`。从仓库根目录运行 `python pixel-rearrange/web/build.py`，生成 `pixel-rearrange/像素重排.html`。

## 奶蛙转化器

选择一张照片，页面会等比对齐输入图和固定的奶蛙目标图，再用输入图的像素重排出奶蛙的轮廓。重排完成后，轮廓外的像素逐渐淡成白色，主体保留输入图的像素颜色。支持拖动进度、重播和保存 GIF。[在线使用](https://foyos.github.io/milk-frog/index.html?v=20261209-mask)

源码位于 `milk-frog`。本地预览可在仓库根目录运行 `python -m http.server 8000 --directory milk-frog`，然后访问 [本地页面](http://localhost:8000/)。

## 引用与致谢

- 感谢 Spu7Nix 开源原版 obamify。像素匹配算法和原生应用代码基于该项目改编，并保留原作者的 MIT 版权与许可声明。[原版仓库](https://github.com/Spu7Nix/obamify) · [MIT 许可证](LICENSE)
- 感谢量子菠萝_的中文算法讲解。[B 站视频](https://www.bilibili.com/video/BV1Vb1eznEBA)
- 奶蛙轮廓参考图由本项目用户提供。原作者及图片授权信息尚未确认，代码的 MIT 许可不涵盖该图片。[图片文件](milk-frog/frog.jpg)
