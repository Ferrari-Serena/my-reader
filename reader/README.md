# 阅读器（Reader）

基于 Vue 3 + Vite 的阅读器项目，使用 Vue 3 `<script setup>` 单文件组件（SFC）开发，由 Vite 提供开发服务器与生产构建能力。

## 依赖安装

本地开发使用 `npm install` 安装依赖；在 CI 或干净环境中请使用 `npm ci`，它会严格按照 `package-lock.json` 安装，确保依赖版本与 lockfile 完全一致，避免环境差异导致的构建/测试不一致。

## 开发命令

### `npm test`

运行项目测试套件，校验核心逻辑与组件行为。提交代码前请确保测试全部通过。

### `npm run build`

构建生产环境包，产物输出到 `dist/` 目录，可直接部署到静态服务器。

## 说明

- 组件统一使用 Vue 3 `<script setup>` 语法，详见 [script setup 文档](https://v3.vuejs.org/api/sfc-script-setup.html)。
- IDE 支持建议参考 [Vue 官方工具指南](https://vuejs.org/guide/scaling-up/tooling.html)。
