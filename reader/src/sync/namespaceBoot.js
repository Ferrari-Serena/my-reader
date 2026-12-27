/**
 * 启动最早的一步：定账号分区（§8.11.2）。
 * main.js 把本模块放在第一个 import —— ES module 按 import 顺序求值，所以这里的
 * `initNamespace()` 早于任何模块（尤其 useSync 读 `reader-sync-code`）碰 localStorage。
 */
import { initNamespace } from '../storage/namespace.js'

initNamespace()
