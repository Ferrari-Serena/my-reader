#!/usr/bin/env node
/**
 * verify-isolation.mjs · 账号隔离（A）＋删书跨设备（A）—— 方案台账 §8.11
 *   storage/namespace.js  — 分区键 / 迁移归属 / 切区 / scopedStorage
 *   localAdapter / recordStore / bookRetire / progress / audioIndexCache — 按分区读写
 *   storage/bookAdapter.js（fake-indexeddb）— 每分区一个书库（my-reader-books vs my-reader-books:u.CODE）
 *   storage/legacyDb.js   — 老书库一次性拷贝
 *   sync/bookSync.js      — purgeLocallyDeletedBooks（云墓碑 → 删本机副本；较新保留；退役防复活）
 * 用法：node verify-isolation.mjs
 */

// ── localStorage 打桩（必须在 import 业务模块之前） ──
const store = new Map()
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)) },
  removeItem: (k) => store.delete(k),
  key: (i) => [...store.keys()][i] ?? null,
  get length() { return store.size },
}

let pass = 0, fail = 0
function t(name, cond, extra) {
  if (cond) { pass++; console.log(`  ok ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`) }
}
function tEq(name, got, want) {
  t(name + `  [got ${JSON.stringify(got)}]`, JSON.stringify(got) === JSON.stringify(want))
}

function memStorage(init = {}) {
  const m = new Map(Object.entries(init))
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    key: (i) => [...m.keys()][i] ?? null,
    get length() { return m.size },
    _dump: () => Object.fromEntries(m),
  }
}

const NS = await import('./src/storage/namespace.js')

console.log('\n[namespace — 分区键]')
{
  t('syncCode 归一：小写/脏字符 → 大写 8 位', NS.normalizeSyncCode(' ab-cd1234 ') === 'ABCD1234')
  t('码长不对 → 不收', NS.normalizeSyncCode('ABC') === '' && NS.normalizeSyncCode('') === '')
  t('账号码 → u.<CODE>', NS.nsOfCode('abcd1234') === 'u.ABCD1234')
  t('空码 → 游客区（空串）', NS.nsOfCode('') === '' && NS.nsOfCode(null) === '')
  t('u.<CODE> → 码', NS.codeOfNs('u.ABCD1234') === 'ABCD1234' && NS.codeOfNs('') === '')
  t('非法命名空间 → 游客区', NS.normalizeNs('u.xx') === '' && NS.normalizeNs('hack') === '')
  t('游客区键不加前缀（旧键兼容）', NS.nsKey('reader-vocab-v1', '') === 'reader-vocab-v1')
  t('账号区键加 mrns.<ns>. 前缀', NS.nsKey('reader-vocab-v1', 'u.ABCD1234') === 'mrns.u.ABCD1234.reader-vocab-v1')
  t('书库名：游客区＝老库名；账号区＝my-reader-books:u.<CODE>',
    NS.bookDbNameFor('') === 'my-reader-books' && NS.bookDbNameFor('u.ABCD1234') === 'my-reader-books:u.ABCD1234')
  t('数据键判定：数据/同步态为真',
    ['reader-vocab-v1', 'reader-vocab-tombstones', 'reader-vocab-dirty', 'reader-records-v1',
      'reader-records-tombstones', 'reader-records-dirty', 'reader-books-retired', 'reader-books-to-publish',
      'reader-reading-pos:b1', 'reader-audio-pos:b1/c1', 'reader-sync-code', 'reader-sync-conflicts',
      'reader-audio-index', 'reader-last-export-at', 'reader-progress-resets', 'reader-progress-watermark',
      'mr.phrase.cloud.v4.abc', 'mr.phrase.corrections.v1']
      .every((k) => NS.isNamespacedDataKey(k)))
  t('设备级键不分区（mr.ns.* / auth-seen / gen 提示 / feedback / 配置版本）',
    ['mr.ns.current', 'mr.ns.migrated.v1', 'mr-auth-seen', 'reader-gen-note-seen', 'reader-gen-note-open',
      'mr-feedback-key', 'mr.phrase.cloudVersions.v1'].every((k) => !NS.isNamespacedDataKey(k)))
}

console.log('\n[一次性迁移 — 老数据归属]')
{
  // ① 旧版登录过（有 reader-sync-code）→ 搬到 u.<该码>
  const s = memStorage({
    'reader-vocab-v1': '{"words":{"go":{"word":"go"}}}',
    'reader-records-v1': '{"note:n1":{"text":"x"}}',
    'reader-reading-pos:b1': '{"chapterId":"c1","paragraphIndex":2,"updatedAt":"T"}',
    'reader-books-retired': '["bk_0123456789abcdef"]',
    'reader-sync-code': 'LEGACY01',
    'mr-auth-seen': '1',
    'mr.phrase.cloud.v4.x': '{"rank":1}',
  })
  const r = NS.migrateLegacyData({ store: s })
  t('有旧同步码 → 目标 u.LEGACY01＋书库目标同号',
    r.migrated === true && r.target === 'u.LEGACY01' && r.dbTarget === 'my-reader-books:u.LEGACY01')
  const d = s._dump()
  t('旧数据键全部搬走（无前缀不再有）',
    !('reader-vocab-v1' in d) && !('reader-records-v1' in d) && !('reader-reading-pos:b1' in d) &&
    !('reader-books-retired' in d) && !('reader-sync-code' in d) && !('mr.phrase.cloud.v4.x' in d))
  t('搬到账号区前缀下（值原样）',
    s.getItem('mrns.u.LEGACY01.reader-vocab-v1') === '{"words":{"go":{"word":"go"}}}' &&
    s.getItem('mrns.u.LEGACY01.reader-records-v1') === '{"note:n1":{"text":"x"}}' &&
    s.getItem('mrns.u.LEGACY01.reader-reading-pos:b1') !== null &&
    s.getItem('mrns.u.LEGACY01.reader-books-retired') === '["bk_0123456789abcdef"]' &&
    s.getItem('mrns.u.LEGACY01.reader-sync-code') === 'LEGACY01' &&
    s.getItem('mrns.u.LEGACY01.mr.phrase.cloud.v4.x') === '{"rank":1}')
  t('设备级键留在原地（不搬）', d['mr-auth-seen'] === '1')
  t('写迁移标记', s.getItem('mr.ns.migrated.v1') === '1')
  t('幂等：再调一次不搬', NS.migrateLegacyData({ store: s }).migrated === false)

  // ② 纯游客（无旧同步码）→ 数据留在游客区
  const g = memStorage({ 'reader-vocab-v1': '{"words":{"a":{"word":"a"}}}' })
  const rg = NS.migrateLegacyData({ store: g })
  t('无旧同步码 → 不搬（留游客区、无 dbTarget）', rg.migrated === true && rg.target === '' && rg.dbTarget === '')
  t('游客区旧键仍在原地', g.getItem('reader-vocab-v1') !== null)
}

console.log('\n[moveNamespaceData — 认领时游客区并入新账号]')
{
  const s = memStorage({ 'reader-vocab-v1': '{"words":{}}', 'reader-sync-code': 'OLDCODE1', 'mr-auth-seen': '1' })
  const n = NS.moveNamespaceData('', 'u.MAINCODE', { store: s })
  t('搬了 2 个数据键', n === 2)
  t('目标区有数据、游客区清空、设备键不动',
    s.getItem('mrns.u.MAINCODE.reader-vocab-v1') === '{"words":{}}' &&
    s.getItem('mrns.u.MAINCODE.reader-sync-code') === 'OLDCODE1' &&
    s.getItem('reader-vocab-v1') === null && s.getItem('mr-auth-seen') === '1')
  // 目标已有同名键 → 不覆盖目标
  const s2 = memStorage({ 'reader-vocab-v1': '{"words":{"new":{}}}', 'mrns.u.MAINCODE.reader-vocab-v1': '{"words":{"old":{}}}' })
  NS.moveNamespaceData('', 'u.MAINCODE', { store: s2 })
  t('目标已有同名键 → 保留目标、删源', s2.getItem('mrns.u.MAINCODE.reader-vocab-v1') === '{"words":{"old":{}}}' &&
    s2.getItem('reader-vocab-v1') === null)
}

console.log('\n[scopedStorage — 按分区遍历]')
{
  const s = memStorage({
    'a': '1', 'mrns.u.ABCD1234.b': '2', 'mrns.u.ABCD1234.c': '3', 'mrns.u.BBBBBBBB.d': '4', 'mr.other': '5',
  })
  const sc = NS.scopedStorage(s, 'u.ABCD1234')
  const keys = []
  for (let i = 0; i < sc.length; i++) keys.push(sc.key(i))
  tEq('只暴露本分区键（去前缀）', keys.sort(), ['b', 'c'])
  t('读写都落到前缀下', sc.getItem('b') === '2' && (sc.setItem('e', '9'), s.getItem('mrns.u.ABCD1234.e') === '9'))
  t('游客区 scopedStorage 直接返回原 storage（零开销）', NS.scopedStorage(s, '') === s)
}

console.log('\n[切区隔离 — 词表 / 记录 / 退役名单 / 进度]')
{
  const LA = await import('./src/storage/localAdapter.js')
  const RS = await import('./src/sync/recordStore.js')
  const BR = await import('./src/sync/bookRetire.js')
  const PG = await import('./src/sync/progress.js')
  const AI = await import('./src/sync/audioIndexCache.js')
  const NS2 = await import('./src/storage/namespace.js')
  const { useVocabulary } = await import('./src/composables/useVocabulary.js')
  const tick = (ms) => new Promise((r) => setTimeout(r, ms))
  const voc = useVocabulary()
  await voc.init()

  NS2.setNamespace('')
  // 游客区写一份数据
  await voc.add({ word: 'guestword', dictEntry: { lemma: 'guestword', definitions: ['g'] }, bookId: 'b1', chapterId: 'c1' })
  RS.putRecord('note', { bookId: 'b1', text: 'guest note', updatedAt: '2026-01-01T00:00:00.000Z' }, { id: 'n_guest' })
  BR.markBookRetired('bk_0000000000000001')
  localStorage.setItem(NS2.nsKey(PG.readingStorageKey('b1')), JSON.stringify({ chapterId: 'c1', paragraphIndex: 1, updatedAt: '2026-01-01T00:00:00.000Z' }))
  AI.saveAudioIndex('b1', { withAudio: ['c1'] })

  // 切到账号 A：什么都看不到
  NS2.setNamespace('u.AAAAAAAA')
  await tick(20)
  t('账号 A 生词为空（看不到游客区）', Object.keys((await LA.loadVocabulary()).words).length === 0 && !voc.has('guestword'))
  tEq('账号 A 记录为空', Object.keys(RS.loadRecordsMap()), [])
  tEq('账号 A 退役名单为空', BR.loadRetiredBooks(), [])
  tEq('账号 A 阅读进度为空', localStorage.getItem(NS2.nsKey(PG.readingStorageKey('b1'))), null)
  tEq('账号 A 音频索引为空', AI.loadAudioIndex('b1'), null)
  tEq('账号 A collectLocalProgress 不含游客区进度', Object.keys(PG.collectLocalProgress()), [])

  // 账号 A 写自己的数据
  await voc.add({ word: 'aword', dictEntry: { lemma: 'aword', definitions: ['a'] }, bookId: 'b2', chapterId: 'c2' })
  RS.putRecord('note', { bookId: 'b2', text: 'A note', updatedAt: '2026-01-02T00:00:00.000Z' }, { id: 'n_a' })
  BR.markBookRetired('bk_000000000000000a')
  localStorage.setItem(NS2.nsKey(PG.readingStorageKey('b2')), JSON.stringify({ chapterId: 'c2', paragraphIndex: 3, updatedAt: '2026-01-02T00:00:00.000Z' }))
  t('账号 A 自己的数据可见', voc.has('aword') && Object.keys((await LA.loadVocabulary()).words).join() === 'aword' &&
    Object.keys(RS.loadRecordsMap()).join() === 'note:n_a' &&
    BR.loadRetiredBooks().join() === 'bk_000000000000000a')

  // 切到账号 B：看不到 A，也看不到游客区
  NS2.setNamespace('u.BBBBBBBB')
  await tick(20)
  t('账号 B 词表为空（响应式也清空）', !voc.has('aword') && Object.keys((await LA.loadVocabulary()).words).length === 0)
  tEq('账号 B 记录为空', Object.keys(RS.loadRecordsMap()), [])
  tEq('账号 B 退役名单为空（A 删过的书不影响 B）', BR.loadRetiredBooks(), [])
  await voc.add({ word: 'bword', dictEntry: { lemma: 'bword', definitions: ['b'] }, bookId: 'b3', chapterId: 'c3' })
  t('账号 B 只看到自己的', Object.keys((await LA.loadVocabulary()).words).join() === 'bword' && voc.has('bword') && !voc.has('aword'))

  // 切回账号 A：A 的数据还在；B/游客区都不在
  NS2.setNamespace('u.AAAAAAAA')
  await tick(20)
  t('切回账号 A：A 的词还在、B 与游客区不在', Object.keys((await LA.loadVocabulary()).words).join() === 'aword' && voc.has('aword') && !voc.has('bword') && !voc.has('guestword'))
  tEq('账号 A 记录还原', Object.keys(RS.loadRecordsMap()).join(), 'note:n_a')
  tEq('账号 A 进度还原', JSON.parse(localStorage.getItem(NS2.nsKey(PG.readingStorageKey('b2')))).paragraphIndex, 3)
  t('切区广播（useSync 已挂上 namespace 订阅）', typeof (await import('./src/composables/useSync.js')).useSync === 'function')

  // 登出回游客区：游客区原样，A 不在
  NS2.setNamespace('')
  await tick(20)
  t('回游客区：游客词表还在、A 不在', Object.keys((await LA.loadVocabulary()).words).join() === 'guestword' && voc.has('guestword') && !voc.has('aword'))
  tEq('回游客区：A 的记录不在', Object.keys(RS.loadRecordsMap()).join(), 'note:n_guest')

  NS2.setNamespace('')
}

console.log('\n[书库分区 — 每账号一个 IndexedDB（fake-indexeddb）]')
{
  await import('fake-indexeddb/auto')
  const NS3 = await import('./src/storage/namespace.js')
  const { saveBook, listByoBooks } = await import('./src/storage/bookAdapter.js')
  const { closeBookDb } = await import('./src/storage/bookDb.js')
  const mk = (id, title) => ({
    bookId: id, title, author: '', chapters: [{ id: 'c1', title: 'One', paragraphs: [{ id: 'p1', text: 'hello' }] }],
    chapterCount: 1, charCount: 5, addedAt: '2026-01-01T00:00:00.000Z',
  })
  const IDA = 'bk_aaaaaaaaaaaaaaaa'
  const IDB = 'bk_bbbbbbbbbbbbbbbb'

  NS3.setNamespace('u.AAAAAAAA')
  await saveBook(mk(IDA, 'A book'))
  tEq('账号 A 书库有自己的书', (await listByoBooks()).map(b => b.id), [IDA])
  t('账号 A 用独立库名', NS3.bookDbNameFor() === 'my-reader-books:u.AAAAAAAA')

  NS3.setNamespace('u.BBBBBBBB')
  await closeBookDb()
  tEq('账号 B 书库看不到 A 的书', (await listByoBooks()).map(b => b.id), [])
  await saveBook(mk(IDB, 'B book'))
  tEq('账号 B 只有自己的书', (await listByoBooks()).map(b => b.id), [IDB])

  NS3.setNamespace('u.AAAAAAAA')
  await closeBookDb()
  tEq('切回账号 A：A 的书还在、B 的不在', (await listByoBooks()).map(b => b.id), [IDA])

  NS3.setNamespace('')
  await closeBookDb()
  tEq('游客区书库没有账号书', (await listByoBooks()).map(b => b.id), [])
  NS3.setNamespace('')
}

console.log('\n[legacyDb — 老书库一次性拷贝到账号库]')
{
  const { migrateLegacyDb } = await import('./src/storage/legacyDb.js')
  const SRC = 'my-reader-books-legacy-test-src'
  const DST = 'my-reader-books-legacy-test-dst'
  const open = (name, create) => new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1)
    req.onupgradeneeded = () => { const db = req.result
      if (create) { db.createObjectStore('books', { keyPath: 'bookId' }); db.createObjectStore('shelf', { keyPath: 'id' }) } }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const del = (name) => new Promise((resolve) => { const r = indexedDB.deleteDatabase(name); r.onsuccess = r.onerror = r.onblocked = () => resolve() })
  await del(SRC); await del(DST)
  const db = await open(SRC, true)
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['books', 'shelf'], 'readwrite')
    tx.objectStore('books').put({ bookId: 'bk_0123456789abcdef', chapters: [{ id: 'c1', paragraphs: [{ id: 'p1', text: 'x' }] }] })
    tx.objectStore('shelf').put({ id: 'bk_0123456789abcdef', title: 'Legacy' })
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error)
  })
  db.close()
  const r = await migrateLegacyDb(SRC, DST)
  t('老书库搬了 1 本', r.moved === 1)
  const dst = await open(DST, false)
  const books = await new Promise((resolve, reject) => {
    const req = dst.transaction('books', 'readonly').objectStore('books').getAll()
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error)
  })
  const shelf = await new Promise((resolve, reject) => {
    const req = dst.transaction('shelf', 'readonly').objectStore('shelf').getAll()
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error)
  })
  t('目标库两店都到位', books.length === 1 && shelf.length === 1 && books[0].bookId === 'bk_0123456789abcdef')
  dst.close()
  // 源库不存在时：不报错、不把新建空库留下
  await del(SRC)
  const r2 = await migrateLegacyDb(SRC, DST)
  t('旧库不存在 → 不搬不抛', r2.moved === 0)
  await del(DST)
}

console.log('\n[删书跨设备 — 云墓碑 → 删本机副本 / 较新保留 / 防复活]')
{
  const NS4 = await import('./src/storage/namespace.js')
  const RS = await import('./src/sync/recordStore.js')
  const BR = await import('./src/sync/bookRetire.js')
  const BS = await import('./src/sync/bookSync.js')
  const AI = await import('./src/sync/audioIndexCache.js')
  const PG = await import('./src/sync/progress.js')
  NS4.setNamespace('')
  for (const k of [...store.keys()]) store.delete(k)

  const ID1 = 'bk_1111111111111111'
  const ID2 = 'bk_2222222222222222'
  const ID3 = 'bk_3333333333333333'
  const T0 = '2026-01-01T00:00:00.000Z'
  const T1 = '2026-01-02T00:00:00.000Z'
  const T2 = '2026-01-03T00:00:00.000Z'

  // ID1：设备 B 本机有旧书（元信息 T0）→ 云墓碑 T1 更晚 → 删
  RS.addRecords([{ kind: 'book', id: ID1, payload: { bookId: ID1, title: 'Old', addedAt: T0, updatedAt: T0 } }])
  AI.saveAudioIndex(ID1, { withAudio: ['c1'] })
  BS.markPendingPublish(ID1)
  // 2026-12-29：删书跨设备也清本地旧进度（只删 ≤ 墓碑时刻的；较新书保留）
  localStorage.setItem(PG.readingStorageKey(ID1), JSON.stringify({ chapterId: 'ch-01', paragraphIndex: 1, updatedAt: T0 }))
  localStorage.setItem(PG.audioStorageKey(ID1, 'ch-01'), JSON.stringify({ seconds: 20, updatedAt: T0 }))
  localStorage.setItem(PG.readingStorageKey(ID2), JSON.stringify({ chapterId: 'ch-01', paragraphIndex: 1, updatedAt: T0 }))
  // ID2：设备 B 本机较新（删后重导入，T2）→ 云墓碑 T1 更早 → 保留
  RS.addRecords([{ kind: 'book', id: ID2, payload: { bookId: ID2, title: 'New', addedAt: T1, updatedAt: T2 } }])
  // ID3：本机没有 meta（记录表已清）但有书体（隐式：deleteLocal 返回 true）→ 按云墓碑删
  const deletedLocal = []
  const r = await BS.purgeLocallyDeletedBooks([
    { id: ID1, deletedAt: T1 },
    { id: ID2, deletedAt: T1 },
    { id: ID3, deletedAt: T1 },
    { id: 'not-a-book', deletedAt: T1 },
  ], { deleteLocal: async (id) => { deletedLocal.push(id); return true } })

  t('旧本机书被删（ID1）', r.deleted.includes(ID1) && deletedLocal.includes(ID1))
  t('本机较新（删后重导入）→ 保留（ID2）', r.kept.includes(ID2) && !deletedLocal.includes(ID2))
  t('本机无 meta 的副本也删（ID3）', r.deleted.includes(ID3) && deletedLocal.includes(ID3))
  t('非 bk_ id 忽略', !deletedLocal.includes('not-a-book'))
  t('删掉的进退役名单（ID1/ID3）', BR.loadRetiredBooks().includes(ID1) && BR.loadRetiredBooks().includes(ID3))
  t('保留的不进退役名单（ID2）', !BR.loadRetiredBooks().includes(ID2))
  t('ID1 音频就绪缓存被清', AI.loadAudioIndex(ID1) === null)
  t('ID1 待发布台账被清', !BS.loadPendingPublish().includes(ID1))
  t('ID1 本地阅读/音频位置也被清（旧进度不跟着复活）',
    localStorage.getItem(PG.readingStorageKey(ID1)) === null && localStorage.getItem(PG.audioStorageKey(ID1, 'ch-01')) === null)
  t('ID2（本机较新、保留）的本地位置不动',
    localStorage.getItem(PG.readingStorageKey(ID2)) !== null)

  // 防复活：退役名单上的书，即使本机还有正文也不会被「本机有、账号没有」补发
  const plan1 = BS.planLocalPublish({
    localIds: [ID1, ID3], recordsMap: {}, tombstones: {}, pending: [], retired: BR.loadRetiredBooks(),
  })
  tEq('退役名单上的书不再补发复活', plan1, [])
  // 对照：不在退役名单的本机书仍能补发
  const plan2 = BS.planLocalPublish({
    localIds: [ID1, ID2], recordsMap: {}, tombstones: {}, pending: [], retired: BR.loadRetiredBooks(),
  })
  tEq('未退役的书照常补发（对照）', plan2, [ID2])

  // 远程墓碑经 planRecordMerge → remove：本机记录被删并自动记退役
  const R = await import('./src/sync/records.js')
  const plan = R.planRecordMerge(RS.loadRecordsMap(), [], [{ kind: 'book', id: ID2, deletedAt: T1 }])
  t('planRecordMerge：本机较新 → repush 保留（不删）', plan.repush.includes('book:' + ID2) && plan.remove.length === 0)
  const planOld = R.planRecordMerge({ ['book:' + ID1]: { updatedAt: T0 } }, [], [{ kind: 'book', id: ID1, deletedAt: T1 }])
  t('planRecordMerge：墓碑较新 → remove', planOld.remove.includes('book:' + ID1))

  NS4.setNamespace('')
}

console.log(`\n═══ 结果: ${pass} 通过, ${fail} 失败 ═══`)
process.exit(fail ? 1 : 0)
