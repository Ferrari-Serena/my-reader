#!/usr/bin/env node
/**
 * verify-legalview.mjs · 法务页纯逻辑（投诉分类／字段／校验／正文／回执号）
 * 跑法：node verify-legalview.mjs（已挂进 npm test 链）
 * 口径：W-07 律师答复 2026-12-23（1195 条有效通知：真实身份信息＋初步证据，缺一不可）
 */
import * as L from './src/utils/legalView.js'
import * as D from './src/utils/legalDocs.js'

let pass = 0, fail = 0
function t(name, cond) {
  if (cond) { pass++; console.log('  ok ' + name) }
  else { fail++; console.log('  FAIL ' + name) }
}

console.log('[legalView — 分类与字段常量]')
{
  t('分类六档', Array.isArray(L.COMPLAINT_CATEGORIES) && L.COMPLAINT_CATEGORIES.length === 6)
  t('含「其他（需说明）」', L.COMPLAINT_CATEGORIES.includes(L.OTHER_CATEGORY))
  t('身份证明类型三档', L.ID_TYPES.length === 3 && L.ID_TYPES.includes('个人身份证') && L.ID_TYPES.includes('企业执照') && L.ID_TYPES.includes('代理授权书'))
  t('真实性声明含 1195 条第 3 款', L.TRUTH_STATEMENT.includes('1195 条第 3 款'))
  t('回执文案含「不代表已认定侵权或已受理」', L.RECEIPT_TEXT.includes('不代表已认定侵权或已受理'))
  t('时限 3/5/1/15', L.COMPLAINT_SLA.receiptWorkdays === 3 && L.COMPLAINT_SLA.reviewWorkdays === 5 && L.COMPLAINT_SLA.takedownWorkdays === 1 && L.COMPLAINT_SLA.counterNoticeDays === 15)
}

console.log('[legalView — 正文]')
{
  const msg = L.composeComplaintMessage({
    complainant: '  张三  ', contact: 'a@b.co', idType: '个人身份证',
    workName: '作品 A', location: '上传书名 + 第 2 章', category: '作品侵权（文字）',
    evidence: 'ISBN 978-7-000-00000-0', description: '第 2 章被全文上传',
  })
  t('带前缀与分类', msg.startsWith(L.COMPLAINT_PREFIX) && msg.includes('分类：作品侵权（文字）'))
  t('字段都进正文', msg.includes('投诉人姓名/名称：张三') && msg.includes('联系方式（邮箱）：a@b.co') && msg.includes('身份证明类型：个人身份证'))
  t('作品/定位/证据进正文', msg.includes('被投诉作品名称：作品 A') && msg.includes('侵权定位：上传书名 + 第 2 章') && msg.includes('初步证据：ISBN 978-7-000-00000-0'))
  t('真实性声明进正文', msg.includes('真实性声明：已勾选'))
  t('默认分类', L.composeComplaintMessage({}).includes('分类：' + L.COMPLAINT_CATEGORY))
}

console.log('[legalView — 校验：缺一不可]')
{
  const ok = {
    complainant: '张三', contact: 'a@b.co', idType: '个人身份证',
    workName: '作品 A', location: '上传书名 + 第 2 章', category: '作品侵权（文字）',
    evidence: 'ISBN 978-7-000-00000-0', description: '', agreed: true,
  }
  t('通过', L.complaintProblem(ok) === null)
  t('缺投诉人', /投诉人姓名/.test(L.complaintProblem({ ...ok, complainant: '' })))
  t('缺邮箱', /联系方式（邮箱）/.test(L.complaintProblem({ ...ok, contact: '' })))
  t('邮箱格式', /邮箱格式/.test(L.complaintProblem({ ...ok, contact: 'not-an-email' })))
  t('缺身份证明类型', /身份证明类型/.test(L.complaintProblem({ ...ok, idType: '' })))
  t('身份证明类型非法', /身份证明类型无效/.test(L.complaintProblem({ ...ok, idType: '护照' })))
  t('缺作品名称', /被投诉作品名称/.test(L.complaintProblem({ ...ok, workName: '' })))
  t('缺侵权定位', /侵权定位/.test(L.complaintProblem({ ...ok, location: '' })))
  t('缺侵权类型', /侵权类型/.test(L.complaintProblem({ ...ok, category: '' })))
  t('侵权类型非法', /侵权类型无效/.test(L.complaintProblem({ ...ok, category: '乱写' })))
  t('缺初步证据', /初步证据/.test(L.complaintProblem({ ...ok, evidence: '' })))
  t('其他类需说明', /不少于 10/.test(L.complaintProblem({ ...ok, category: L.OTHER_CATEGORY, description: '太短' })))
  t('其他类说明够长通过', L.complaintProblem({ ...ok, category: L.OTHER_CATEGORY, description: '这是一段足够长的其他类型说明文字' }) === null)
  t('说明太长', /1500/.test(L.complaintProblem({ ...ok, description: 'x'.repeat(1501) })))
  t('未勾选真实性声明', /真实性声明/.test(L.complaintProblem({ ...ok, agreed: false })))
}

console.log('[legalView — 回执]')
{
  const now = new Date(2026, 10, 17, 12, 0).getTime()
  t('回执号格式', L.receiptNumber(1, now) === 'R-20261117-001')
  t('三位补零', L.receiptNumber(42, now) === 'R-20261117-042')
  t('超三位不截断', L.receiptNumber(1234, now) === 'R-20261117-1234')
  t('坏 id -> 空串', L.receiptNumber(0, now) === '' && L.receiptNumber('x', now) === '' && L.receiptNumber(null, now) === '')
  t('取最新 id', L.receiptFromItems([{ id: 3 }, { id: 9 }, { id: 6 }]) === 9)
  t('空/坏列表 -> 0', L.receiptFromItems(null) === 0 && L.receiptFromItems([{ id: 0 }, {}]) === 0)
}

console.log('[legalDocs — 正文口径]')
{
  const all = (sections) => sections.flatMap(s => s.paras).join('\n')
  const terms = all(D.TERMS_SECTIONS)
  const privacy = all(D.PRIVACY_SECTIONS)
  t('版本与生效日期', D.LEGAL_VERSION === 'v1' && D.LEGAL_EFFECTIVE_DATE === '2026-12-23')
  t('不提供不推荐不索引出版物', terms.includes('不提供、不推荐、不索引任何出版物'))
  t('TTS/OCR 技术手段', terms.includes('TTS') && terms.includes('OCR') && terms.includes('不构成平台对作品的传播或演绎'))
  t('在线访问不下载', terms.includes('不提供下载、导出、离线播放或分享'))
  t('短期缓存', terms.includes('短期缓存') && terms.includes('用户主动清空后缓存不可恢复'))
  t('配额 4 项与 7 日通知', terms.includes('5 章') && terms.includes('3 本') && terms.includes('80,000') && terms.includes('5 GiB') && terms.includes('提前 7 日通知'))
  t('赠与性便利条款', terms.includes('赠与性便利，非付费对价'))
  t('未满 14 周岁监护', terms.includes('未满 14 周岁用户需在成人监护下使用'))
  t('点词自有节点 0 小时＋提示', terms.includes('平台自有推理节点') && terms.includes('不留存') && terms.includes('本句将用于模型释义'))
  t('OCR 不留存', terms.includes('OCR 识别，平台转发后不留存'))
  t('导出条款与不备份', terms.includes('导出在你的设备本地完成') && terms.includes('平台不备份、不恢复'))
  t('隐私：同步必需/反馈 12 个月/无埋点', privacy.includes('为提供跨端同步服务所必需') && privacy.includes('保留 12 个月') && privacy.includes('不进行任何埋点上报'))
  t('隐私：导出本地/生词哈希归类', privacy.includes('导出在本地浏览器完成') && privacy.includes('用户学习数据'))
  t('隐私：PIPL 47 条 15 个工作日', privacy.includes('第 47 条') && privacy.includes('15 个工作日'))
  t('点词链路披露：Worker 转发＋大陆节点＋缓存不超过 7 天',
    terms.includes('Cloudflare Worker') && terms.includes('中国大陆') &&
    privacy.includes('Cloudflare Worker') && privacy.includes('中国大陆') &&
    privacy.includes('不超过 7 天') && terms.includes('请勿提交含他人隐私信息的句子'))
  t('开源组件与许可：ECDICT MIT／WordNet／Gutenberg 署名',
    privacy.includes('ECDICT') && privacy.includes('MIT License') &&
    privacy.includes('WordNet 3.0') && privacy.includes('Project Gutenberg'))
}

console.log(`\n═══ 结果: ${pass} 通过, ${fail} 失败 ═══`)
process.exit(fail ? 1 : 0)
