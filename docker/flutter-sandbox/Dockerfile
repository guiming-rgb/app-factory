# Flutter 沙箱。版本钉死，和 .github/workflows 的 flutter-version 保持一致；
# stable 会跟随最新版，模板依赖可能突然解析失败。
FROM ghcr.io/cirruslabs/flutter:3.44.8

WORKDIR /workspace

# 预拉常用依赖缓存层（实际工程在运行时挂载到 /workspace）
RUN flutter --version && dart --version
