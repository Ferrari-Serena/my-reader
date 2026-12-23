/**
 * 法务页（UI-08）的纯逻辑：投诉分类、字段校验、正文拼装、回执号。
 * 口径（W-07 律师答复 · 2026-12-23）：
 *   · 《民法典》第 1195 条「有效通知」＝ 真实身份信息 ＋ 初步证据，缺一不可提交；
 *   · 分类六档；必填字段与时限 3／5／1／15 日按律师书面口径落到页面。
 */

export const COMPLAINT_PREFIX = '【侵权投诉】'
export const COMPLAINT_CATEGORIES = Object.freeze([
  '纯文本',
  '作品侵权（文字）',
  '链接/资源侵权',
  '商标/标识侵权',
  '肖像/名誉等其他人格权',
  '其他（需说明）',
])
export const COMPLAINT_CATEGORY = COMPLAINT_CATEGORIES[COMPLAINT_CATEGORIES.length - 1]
export const OTHER_CATEGORY = COMPLAINT_CATEGORY
export const ID_TYPES = Object.freeze(['个人身份证', '企业执照', '代理授权书'])

export const TRUTH_STATEMENT = '本人保证投诉信息真实，虚假投诉愿承担《民法典》1195 条第 3 款责任'
export const RECEIPT_TEXT = '本回执仅表示我们已收到你的投诉材料，不代表已认定侵权或已受理。我们将在 5 个工作日内完成材料完整性审查并邮件告知结果。若材料齐全，将依《民法典》第 1195 条转送上传用户并采取必要措施。'

/** 对外可写的处理时限（律师口径；页面占位直接填）。 */
export const COMPLAINT_SLA = Object.freeze({
  receiptWorkdays: 3,
  reviewWorkdays: 5,
  takedownWorkdays: 1,
  counterNoticeDays: 15,
})

export const MIN_DETAIL = 10
export const MAX_DETAIL = 1500
export const MAX_CONTACT = 120
export const MAX_FIELD = 300

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const trim = (v) => String(v == null ? '' : v).trim()

export function composeComplaintMessage(fields = {}) {
  const f = fields || {}
  const cat = trim(f.category) || COMPLAINT_CATEGORY
  return [
    COMPLAINT_PREFIX,
    '分类：' + cat,
    '投诉人姓名/名称：' + trim(f.complainant),
    '联系方式（邮箱）：' + trim(f.contact),
    '身份证明类型：' + trim(f.idType),
    '被投诉作品名称：' + trim(f.workName),
    '侵权定位：' + trim(f.location),
    '初步证据：' + trim(f.evidence),
    '具体情况说明：' + (trim(f.description) || '（未填写）'),
    '真实性声明：已勾选（' + TRUTH_STATEMENT + '）',
  ].join('\n')
}

/** 返回第一条错误文案；通过回 null。字段顺序＝页面顺序，缺一不可。 */
export function complaintProblem(fields = {}) {
  const f = fields || {}
  if (!trim(f.complainant)) return '请填写投诉人姓名或名称。'
  if (trim(f.complainant).length > MAX_FIELD) return '投诉人姓名或名称请控制在 ' + MAX_FIELD + ' 字以内。'
  if (!trim(f.contact)) return '请填写联系方式（邮箱）。'
  if (trim(f.contact).length > MAX_CONTACT) return '联系方式请控制在 ' + MAX_CONTACT + ' 字以内。'
  if (!EMAIL_RE.test(trim(f.contact))) return '邮箱格式不正确。'
  if (!trim(f.idType)) return '请选择身份证明类型。'
  if (!ID_TYPES.includes(trim(f.idType))) return '身份证明类型无效。'
  if (!trim(f.workName)) return '请填写被投诉作品名称。'
  if (!trim(f.location)) return '请填写侵权定位（上传书名及章节号或截图说明）。'
  if (!trim(f.category)) return '请选择侵权类型。'
  if (!COMPLAINT_CATEGORIES.includes(trim(f.category))) return '侵权类型无效。'
  if (!trim(f.evidence)) return '请提供至少一项初步证据（ISBN／版权页／授权链截图说明）。'
  const d = trim(f.description)
  if (trim(f.category) === OTHER_CATEGORY && d.length < MIN_DETAIL) {
    return '选择「其他（需说明）」时请填写不少于 ' + MIN_DETAIL + ' 个字的具体情况说明。'
  }
  if (d.length > MAX_DETAIL) return '具体情况说明请控制在 ' + MAX_DETAIL + ' 字以内。'
  if (!f.agreed) return '请先勾选真实性声明。'
  return null
}

const pad3 = (n) => String(n).padStart(3, '0')

/** R-20261117-001；id 认不出回空串（不编回执号）。 */
export function receiptNumber(id, now = Date.now()) {
  const n = Number(id)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(Number.isFinite(now) ? now : Date.now())
  const ymd = String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0')
  return 'R-' + ymd + '-' + pad3(Math.floor(n))
}

/** 从「我提过的」里取最新一条的 id（越大越新）；取不到回 0。 */
export function receiptFromItems(items) {
  let best = 0
  for (const it of Array.isArray(items) ? items : []) {
    const n = Number(it && it.id)
    if (Number.isFinite(n) && n > best) best = n
  }
  return best
}
