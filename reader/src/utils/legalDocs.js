/**
 * 法务页正文（用户协议＋隐私说明）。
 * 口径：W-07 律师答复整理（2026-12-23）＋ Ferrari 当日裁定：
 *   · 年龄＝未满 14 周岁用户需在成人监护下使用；
 *   · 免费额度提前 7 日通知；对外按「短期缓存」口径；
 *   · OCR 保持转发不留存；点词句子传平台自有推理节点（hub qwen4），0 小时不留存，点词轻提示；
 *   · 导出保持「笔记＋卡片」口径；生词哈希按用户学习数据管理。
 */

export const LEGAL_VERSION = 'v1'
export const LEGAL_EFFECTIVE_DATE = '2026-12-23'

export const TERMS_SECTIONS = Object.freeze([
  {
    title: '一、服务说明',
    paras: [
      'my-reader 是个人学习阅读与音频辅助工具。平台不提供、不推荐、不索引任何出版物；全部文本均由用户自行上传。',
      'TTS（文本转语音）与 OCR（文字识别）仅为技术实现手段；平台基于用户上传内容生成的音频，不构成平台对作品的传播或演绎。作品权利归属与侵权责任由上传用户承担。',
      '用户保证对上传文本享有著作权或合法持有依据，仅用于个人学习；因上传内容引发的第三方权利主张由用户自行承担。',
    ],
  },
  {
    title: '二、账号注册与使用',
    paras: [
      '你应如实注册并妥善保管账号、密码与会话；因保管不善造成的损失由你承担。',
      '未满 14 周岁用户需在成人监护下使用。',
      '你可随时申请注销账号；注销后平台将依《个人信息保护法》第 47 条在 15 个工作日内删除或匿名化你的个人信息。账号注销前建议你先导出学习数据。',
    ],
  },
  {
    title: '三、上传内容与使用规范',
    paras: [
      '你仅可上传自己享有著作权或合法持有依据的文本，并仅用于个人学习。',
      '不得上传法律法规禁止的内容，不得侵犯他人著作权、商标权、肖像权、名誉权等合法权益。',
      '平台对上传内容不做事前审查，但保留依《民法典》第 1195 条处理侵权投诉的权利。',
    ],
  },
  {
    title: '四、音频与解析内容',
    paras: [
      '音频与解析文本仅限账号内在服务存续期间在线访问；平台不提供下载、导出、离线播放或分享。',
      '为满足播放性能，系统会做短期缓存；用户主动清空后缓存不可恢复，可在配额内重新生成。',
      '产品内配额页展示的免费配额为：每日 5 章、每月 3 本整本音频、每日 80,000 字符、音频存储 5 GiB。配额规则见产品内说明，平台可因运营需要调整并提前通知。',
      '免费额度系平台基于运营成本提供的赠与性便利，非付费对价，平台可在提前 7 日通知后调整或终止，不承担由此产生的责任。',
    ],
  },
  {
    title: '五、点词释义与 OCR',
    paras: [
      '使用上下文取词释义功能时，被点句子会经 Cloudflare Worker 转发至部署于中国大陆的平台自有推理节点，仅用于取词释义，不用于其他目的；平台不留存句子原文（请求完成后即丢弃，不保留原文），服务端仅保留不含原文的结果缓存（不超过 7 天）。点词时页面会提示「本句将用于模型释义」，请勿提交含他人隐私信息的句子。',
      '扫描页图像仅用于 OCR 识别，平台转发后不留存。',
      '当前版本不进行任何埋点上报；未来若新增将另行告知并征得同意。',
    ],
  },
  {
    title: '六、数据导出',
    paras: [
      '你可以随时在「账号 → 导出 JSON」获取你的学习数据副本。导出在你的设备本地完成，平台不接触该文件。',
      '导出文件包含你的生词本、笔记与复习记录，不包含音频文件。请自行妥善保管，平台不备份、不恢复丢失的导出文件。',
      '账号注销前建议你先导出；注销后平台将依《个人信息保护法》第 47 条在 15 个工作日内删除或匿名化你的个人信息。',
    ],
  },
  {
    title: '七、侵权投诉',
    paras: [
      '平台按《民法典》第 1195 条、第 1196 条处理侵权投诉：有效通知 → 转送上传用户 → 采取必要措施 → 反通知 → 转送权利人 → 合理期限无诉讼则恢复。',
      '有效通知须包含真实身份信息与初步证据。投诉表单必填项缺一不可：投诉人姓名/名称、联系方式（邮箱）、身份证明类型、被投诉作品名称、侵权定位、侵权类型、初步证据、真实性声明。',
      '处理时限：收到投诉后 3 个工作日内邮件确认已收到；5 个工作日内告知是否构成有效通知；认定侵权后 1 个工作日内采取下架／断开措施并转送上传用户；反通知等待期为 15 日。',
      '投诉人应保证投诉信息真实；因虚假投诉造成他人损害的，依《民法典》第 1195 条第 3 款承担责任。',
    ],
  },
  {
    title: '八、免责与责任限制',
    paras: [
      '因你上传的内容引发的第三方权利主张，由你自行承担。',
      '平台不对上传内容作事前审查，也不对用户上传内容的合法性作任何明示或默示保证。',
      '在法律允许的范围内，平台对因免费额度调整、终止或系统维护造成的影响不承担责任。',
    ],
  },
  {
    title: '九、协议变更与其他',
    paras: [
      '平台可因运营需要调整本协议或相关规则，并以页面公告、站内通知或邮件等方式提前告知；涉及免费额度调整或终止的，提前 7 日通知。',
      '本协议适用中华人民共和国法律；本协议未约定事项，以产品内说明为准。',
    ],
  },
])

export const PRIVACY_SECTIONS = Object.freeze([
  {
    title: '一、我们收集的信息及目的',
    paras: [
      '账号信息：邮箱、密码哈希、会话 cookie——用于账号注册、登录、身份校验与会话维持。',
      '学习数据：生词本、划线、阅读进度——为提供跨端同步服务所必需。',
      '反馈信息：反馈正文、诊断信息及可选联系方式——用户主动提交，仅用于问题定位，保留 12 个月。',
      '统计信息：当前版本不进行任何埋点上报；未来若新增将另行告知并征得同意。',
      '导出文件：导出在本地浏览器完成，不经过平台服务器；导出 JSON 本机生成不上传。',
      '点词释义：被点句子经 Cloudflare Worker 转发至部署于中国大陆的平台自有推理节点用于取词释义，不用于其他目的；平台不留存句子原文（请求完成后即丢弃，不保留原文）；服务端仅保留不含原文的结果缓存（不超过 7 天）。点词时提示「本句将用于模型释义」，请勿提交含他人隐私信息的句子。',
      'OCR 扫描页图像：仅用于识别，转发后不留存。',
      '音频与解析文本：仅限账号内在服务存续期间在线访问；系统为满足播放性能会做短期缓存；用户主动清空后缓存不可恢复，可在配额内重新生成。',
      '生词哈希：按「用户学习数据」归类管理，纳入导出范围，可随时删除。',
    ],
  },
  {
    title: '二、存储与保留期限',
    paras: [
      '账号信息：账号存续期间；注销后依《个人信息保护法》第 47 条在 15 个工作日内删除或匿名化。',
      '学习数据：账号存续期间，支持导出与删除。',
      '反馈信息：保留 12 个月。',
      '点词句子原文：不留存（0 小时）；不含原文的结果缓存：不超过 7 天，到期自动删除。',
      'OCR 扫描页图像：不留存。',
      '音频与解析文本：短期缓存，用户主动清空后不可恢复。',
    ],
  },
  {
    title: '三、数据导出与可携带',
    paras: [
      '你可以随时在「账号 → 导出 JSON」获取你的学习数据副本。导出在你的设备本地完成，平台不接触该文件。账号注销前建议你先导出；注销后平台将依《个人信息保护法》第 47 条在 15 个工作日内删除或匿名化你的个人信息。',
    ],
  },
  {
    title: '四、未满 14 周岁用户',
    paras: [
      '未满 14 周岁用户需在成人监护下使用。不满 14 周岁未成年人的个人信息属于敏感个人信息，处理须取得其父母或其他监护人的同意。',
    ],
  },
  {
    title: '五、你的权利',
    paras: [
      '你可以查询、更正、导出、删除你的个人信息。行使权利可通过本页侵权投诉表单或「发送反馈」入口联系我们。',
    ],
  },
  {
    title: '六、变更与联系方式',
    paras: [
      '本说明更新时，平台会以页面公告、站内通知或邮件等方式告知；重大变更将在生效前 7 日通知。',
      '联系方式：通过「发送反馈」或本页「侵权投诉」表单提交。',
    ],
  },
  {
    title: '七、开源组件与许可',
    paras: [
      '中文词典数据使用 ECDICT（https://github.com/skywind3000/ECDICT，MIT License，Copyright (c) 2025 Linwei）与 ChanMo/LexiBridge（https://github.com/ChanMo/LexiBridge，MIT License，Copyright (c) 2022 ChanMo）；本产品对数据做了修改：选取约 58,283 个词条（LexiBridge 34,730 条＋ECDICT 1.0.28 高频词扩展 23,553 条）、键名转为小写、按首字母分为 26 个分片、释义仅保留音标与词性前缀中文释义。MIT License 全文：Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.',
      '词组词网与义项数据参考 Princeton WordNet 3.0（WordNet License）；本产品对词义做了中文翻译、筛选与裁剪等修改，非 WordNet 原始发行内容。WordNet Release 3.0 许可全文：This software and database is being provided to you, the LICENSEE, by Princeton University under the following license. By obtaining, using and/or copying this software and database, you agree that you have read, understood, and will comply with these terms and conditions. Permission to use, copy, modify and distribute this software and database and its documentation for any purpose and without fee or royalty is hereby granted, provided that you agree to comply with the following copyright notice and statements, including the disclaimer, and that the same appear on ALL copies of the software, database and documentation, including modifications that you make for internal use or for distribution. WordNet 3.0 Copyright 2006 by Princeton University. All rights reserved. THIS SOFTWARE AND DATABASE IS PROVIDED "AS IS" AND PRINCETON UNIVERSITY MAKES NO REPRESENTATIONS OR WARRANTIES, EXPRESS OR IMPLIED. BY WAY OF EXAMPLE, BUT NOT LIMITATION, PRINCETON UNIVERSITY MAKES NO REPRESENTATIONS OR WARRANTIES OF MERCHANT-ABILITY OR FITNESS FOR ANY PARTICULAR PURPOSE OR THAT THE USE OF THE LICENSED SOFTWARE, DATABASE OR DOCUMENTATION WILL NOT INFRINGE ANY THIRD PARTY PATENTS, COPYRIGHTS, TRADEMARKS OR OTHER RIGHTS. The name of Princeton University or Princeton may not be used in advertising or publicity pertaining to distribution of the software and/or database. Title to copyright in this software, database and any associated documentation shall at all times remain with Princeton University and LICENSEE agrees to preserve same.',
      '字体 Source Serif 4 使用 SIL Open Font License 1.1（Copyright 2014 The Source Serif 4 Project Authors）；图标 Lucide 使用 ISC License（Copyright (c) 2026 Lucide Icons and Contributors，部分 Feather 派生图标 MIT License，Copyright (c) 2013-present Cole Bemis）。',
      '例句来源：Project Gutenberg（www.gutenberg.org）；Project Gutenberg 仅为来源标注，不参与、不认可本产品。各例句按所属原著标注书名与作者。',
    ],
  },
])
