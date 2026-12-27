/**
 * 老书库一次性搬迁（2026-12-27 账号分区 A/A · §8.11.2）。
 *
 * 旧版 BYO 书库是全局一个 IndexedDB `my-reader-books`。账号分区后每命名空间一个库
 * （`my-reader-books:u.<CODE>`）。首次迁移时若旧库归某个账号（旧 `reader-sync-code` 存在），
 * 把旧库两店原样拷到目标库，再把旧库删掉。
 *
 * 不 import 业务模块（只吃库名参数），避免与 namespace/bookDb 形成环。
 * 恒不抛：没有 indexedDB / 打不开 / 拷贝失败都回 { moved:0, ... }，不阻断阅读。
 */

const STORES = ['books', 'shelf']

function idbFactory() {
  try { return typeof indexedDB !== 'undefined' && indexedDB ? indexedDB : null } catch { return null }
}

function openDb(factory, name, create) {
  return new Promise((resolve, reject) => {
    let req
    try { req = factory.open(name, 1) } catch (e) { reject(e); return }
    req.onupgradeneeded = () => {
      if (!create) return
      const db = req.result
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'bookId' })
      if (!db.objectStoreNames.contains('shelf')) db.createObjectStore('shelf', { keyPath: 'id' })
    }
    req.onsuccess = () => resolve({ db: req.result, created: false })
    req.onerror = () => reject(req.error)
    req.onblocked = () => reject(new Error('blocked'))
  })
}

function getAll(db, store) {
  return new Promise((resolve, reject) => {
    try {
      if (!db.objectStoreNames.contains(store)) { resolve([]); return }
      const req = db.transaction(store, 'readonly').objectStore(store).getAll()
      req.onsuccess = () => resolve(req.result || [])
      req.onerror = () => reject(req.error)
    } catch (e) { reject(e) }
  })
}

function putAll(db, store, rows) {
  return new Promise((resolve, reject) => {
    if (!rows.length) { resolve(); return }
    try {
      const tx = db.transaction(store, 'readwrite')
      const os = tx.objectStore(store)
      for (const row of rows) os.put(row)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    } catch (e) { reject(e) }
  })
}

function deleteDb(factory, name) {
  return new Promise((resolve) => {
    try {
      const req = factory.deleteDatabase(name)
      req.onsuccess = () => resolve()
      req.onerror = () => resolve()
      req.onblocked = () => resolve()
    } catch { resolve() }
  })
}

/**
 * 旧库 → 目标库（拷贝后删旧库）。若旧库不存在（打开时触发了 upgradeneeded 新建）→ 立刻删掉空库。
 * @returns {Promise<{moved:number, skipped?:boolean}>}
 */
export async function migrateLegacyDb(srcName, dstName, { factory = null } = {}) {
  const f = factory || idbFactory()
  if (!f || !srcName || !dstName || srcName === dstName) return { moved: 0, skipped: true }
  let src = null
  try {
    // 先探测旧库是否存在：不带 create 打开；不存在会触发 upgradeneeded → 记下来
    let created = false
    const res = await new Promise((resolve, reject) => {
      let req
      try { req = f.open(srcName, 1) } catch (e) { reject(e); return }
      req.onupgradeneeded = () => { created = true }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
      req.onblocked = () => reject(new Error('blocked'))
    })
    src = res
    if (created) {
      // 原本没有旧库（第一次打开新建了空库）→ 删掉，别留垃圾
      try { src.close() } catch { /* ignore */ }
      src = null
      await deleteDb(f, srcName)
      return { moved: 0 }
    }
    const books = await getAll(src, 'books')
    const shelf = await getAll(src, 'shelf')
    if (!books.length && !shelf.length) {
      src.close(); src = null
      await deleteDb(f, srcName)
      return { moved: 0 }
    }
    const { db: dst } = await openDb(f, dstName, true)
    try {
      await putAll(dst, 'books', books)
      await putAll(dst, 'shelf', shelf)
    } finally {
      try { dst.close() } catch { /* ignore */ }
    }
    try { src.close() } catch { /* ignore */ }
    src = null
    await deleteDb(f, srcName)
    return { moved: books.length }
  } catch {
    try { if (src) src.close() } catch { /* ignore */ }
    return { moved: 0, error: true }
  }
}
