/**
 * 公司资料 / 开票资料库（祥哥 2026-10-15 需求）
 *
 * 用途：存放 **客户发来的开票资料/证照**（对方发来的多半是图片、PDF、Word/Excel），
 *       以及**自己公司的**营业执照、开票资料（支持多家抬头）。
 * 典型场景：要开票时不用再去微信里翻「XX公司的开票信息.jpg」。
 *
 * 存哪：
 *   文件 → `<数据目录>/公司资料/客户/<客户名>/…` 与 `…/自己公司/<主体名>/…`
 *          （分目录是为了他直接打开文件夹时能看懂；`备份/` 会把整个数据目录备走）
 *   元数据 → `company_docs` 表（归属、分类、标题、原名、大小、时间）
 *   自己公司的开票字段 → `company_profiles` 表（一家一行，支持多抬头）
 *
 * 几个刻意的选择：
 *   · **归属信息走 query 而不是 body**：multer 的 diskStorage 在决定目录/文件名时
 *     就要知道归属，而 text 字段若排在 file 之后，那时 req.body 还是空的
 *     （现有 notes/materials 的上传路由也是这么处理的）。走 query 最稳。
 *   · **扩展名白名单**：客户发来的文件不能什么都收（exe/脚本），只放图片/PDF/Word/Excel/文本；
 *     按**扩展名**判断而不是客户端给的 mime（mime 是客户端说了算的）。
 *   · **文件名保留原名 + 前缀时间戳与随机串**：他要靠文件名认人（「XX公司开票资料.jpg」），
 *     但同名文件不能互相覆盖，所以加前缀而不是整名重编号。
 *   · 删除时**先删库再删文件**，文件删失败只在日志里记 —— 库里没了界面上就看不到了，
 *     反过来（文件删了库还在）才会出现点开 404。
 */
import { Router } from 'express'
import multer from 'multer'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { queryAll, queryOne, execute, saveNow } from '../db.js'
import { copyFileToClipboard } from '../utils/clipboardFile.js'
import { execFile } from 'child_process'

const router = Router()

// 数据根目录：与 db.js / index.js 保持**同一套回退口径**（DATA_DIR 优先，否则 server/），
// 否则开发模式下「公司资料」会落到仓库根，和生产布局不一致
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATA_ROOT = process.env.DATA_DIR || path.join(__dirname, '..', '..')
export const DOCS_ROOT = path.join(DATA_ROOT, '公司资料')

/** 分类预设（可自填） */
export const DOC_CATEGORIES = ['开票资料', '营业执照', '开户许可证', '一般纳税人证明', '合同', '其它']

/**
 * 允许的扩展名（祥哥 2026-10-15 追加要求后放宽）。
 *
 * 覆盖真实来源：
 *   · 微信截图 / 手机拍照 → jpg png gif webp bmp **heic heif**（iPhone 默认就是 HEIC）
 *   · 扫描件 / 电子发票 → **pdf**、**ofd**（国内电子发票常见格式）
 *   · 办公文档 → doc docx xls xlsx **wps et dps**（WPS 三件套，国内办公室很多）
 *   · 纯文本 → txt csv
 *
 * ⚠️ **故意不收 svg / html**：这两类会被 express.static 以同源方式打开，
 * 里面的脚本能拿到页面同源的 localStorage（含接口 token）⇒ 客户发来的文件可变成 XSS 跳板。
 * 图片/PDF 没有这个问题（PDF 由浏览器沙箱化查看器打开）。
 */
const ALLOWED_EXT = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic', 'heif', 'tif', 'tiff',
  'pdf', 'ofd',
  'doc', 'docx', 'xls', 'xlsx', 'wps', 'et', 'dps', 'wpt',
  'txt', 'csv'
])

/** 能在页面上**直接预览**的图片格式（HEIC/TIFF 浏览器解不了，只能存 + 交给系统程序打开） */
const PREVIEWABLE_IMAGE = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'])
const MAX_SIZE = 20 * 1024 * 1024      // 20MB：开票资料/扫描件足够，再大就是拿错文件了

/**
 * 把名字变成安全的目录/文件名片段：去掉路径分隔符与 ..（防目录穿越），
 * 去掉控制字符与 Windows 非法字符；保留中文（他要靠中文认客户）。
 */
export function safeName(s, maxLen = 60) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim()
    .slice(0, maxLen) || '未命名'
}

export const extOf = (name) => {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''))
  return m ? m[1].toLowerCase() : ''
}

/**
 * 修正 multer 给的原始文件名里的**中文乱码**。
 *
 * 浏览器把 `filename="甲方开票资料.png"` 按 UTF-8 原始字节塞进 multipart 头，
 * 而 busboy 默认按 **latin1** 解码 ⇒ 拿到的是「ç”²æ–¹å¼€ç¥¨èµ„æ–™.png」这种串。
 * 别的上传功能看不出来，是因为它们把文件**重命名成序号**（图片1.png）就不管原名了；
 * 这份资料要**靠原名认人**（「XX公司开票资料.jpg」），所以必须还原。
 * 判据：latin1→utf8 重解后不含替换字符 U+FFFD 才算还原成功，否则保持原样（宁可留怪名也不能弄坏）。
 */
export function fixFileName(name) {
  const raw = String(name || '')
  if (!raw || /^[\x20-\x7e]*$/.test(raw)) return raw        // 纯 ASCII，不涉及
  const utf8 = Buffer.from(raw, 'latin1').toString('utf8')
  return utf8.includes('\uFFFD') ? raw : utf8
}

/** 归属目录：客户 → 公司资料/客户/<客户名>；自己公司 → 公司资料/自己公司/<主体名> */
function folderDir(ownerType, ownerName, title, name) {
  const base = ownerDir(ownerType, ownerName)
  const t = safeName(title || '', 60)
  return t ? path.join(base, t, name) : path.join(base, name)
}

export function ownerDir(ownerType, ownerName) {
  const sub = ownerType === 'self' ? '自己公司' : '客户'
  return path.join(DOCS_ROOT, sub, safeName(ownerName))
}

/** 库里的 file_path 存**相对于 DOCS_ROOT 的路径**（换机/换目录后仍然有效） */
const relOf = (abs) => path.relative(DOCS_ROOT, abs).split(path.sep).join('/')
const absOf = (rel) => path.join(DOCS_ROOT, ...String(rel || '').split('/'))

const stamp = () => {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

// ===== 磁盘 → 库：认领「手工放进文件夹」的文件（祥哥 2026-12-04）=====
//
// 起因：列表原先**只读库**。他直接往 `公司资料/…/20261204-公司资料/` 里丢了一个
// 开票资料.docx，界面永远只显示库里那一个 PDF —— 他以为是刷新问题，其实是根本没人读磁盘。
//
// 做法：每次读列表前扫一遍该归属的目录，把「磁盘上有、库里没有」的文件认领进库
// （判重只看**相对路径**）。认领后的记录与上传的完全同构：能预览、下载、设过期、
// 移动、删除，也照常进出备份。反过来：库里记录的文件被手工删了，列表里标
// `file_missing`，界面提示「文件已不在磁盘」，不静默假装还在。
const STAMP_PREFIX = /^\d{8}-\d{6}-[a-z0-9]{4}-/
/** 认领时跳过：Office 临时锁文件（~$xxx.docx）、隐藏文件、系统缩略图缓存 */
const SKIP_FILE = /^(~\$|\.|desktop\.ini$|thumbs\.db$)/i

/** 上传时加了「时间戳-随机-」前缀，显示名去掉它；认领进来的文件保持磁盘上的名字 */
const displayNameOf = (name) => String(name || '').replace(STAMP_PREFIX, '') || String(name || '')

const localStamp = (d) => {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * 扫描某个归属的目录，把磁盘上多出来的文件认领进库。
 * @returns {{added:number}} added = 本次认领了几个（0 就说明磁盘上没有新东西）
 */
export function scanOwnerDocs(ownerType, ownerName) {
  const result = { added: 0 }
  if (!ownerName) return result
  const base = ownerDir(ownerType, ownerName)
  let st = null
  try { st = fs.statSync(base) } catch { return result }   // 目录还没建：没有可认领的
  if (!st.isDirectory()) return result

  const known = new Set(
    queryAll('SELECT file_path FROM company_docs WHERE owner_type = ? AND owner_name = ?', [ownerType, ownerName])
      .map(r => String(r.file_path || ''))
      .filter(Boolean)
  )
  // 目录 → 文件夹。folderDir() 在抬头为空时会多一层「未命名」，所以两套名字都要建索引：
  // 一个是「文件夹目录」，一个是「抬头目录」（判断手工丢在抬头目录里的文件属于哪个抬头）
  const folders = queryAll('SELECT id, name, billing_title FROM company_doc_folders WHERE owner_type = ? AND owner_name = ?', [ownerType, ownerName])
  const folderByDir = new Map()
  const titleOfDir = new Map()
  for (const f of folders) {
    folderByDir.set(folderDir(ownerType, ownerName, f.billing_title || '', f.name), { folderId: Number(f.id) || 0, billingTitle: f.billing_title || '' })
    titleOfDir.set(safeName(f.billing_title || '', 60), f.billing_title || '')
  }

  const resolveTarget = (dir) => {
    const hit = folderByDir.get(dir)
    if (hit) return hit
    if (dir === base) return { folderId: 0, billingTitle: '' }        // 归属根目录 = 未分类（公共资料）
    if (path.dirname(dir) === base) {                                  // 直接躺在抬头目录里
      const t = titleOfDir.get(path.basename(dir))
      return { folderId: 0, billingTitle: t === undefined ? '' : t }
    }
    return { folderId: 0, billingTitle: '' }                           // 再深的未知目录也认下来，至少别丢
  }

  let added = 0
  const walk = (dir) => {
    let ents = []
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of ents) {
      const abs = path.join(dir, ent.name)
      if (ent.isDirectory()) { walk(abs); continue }
      if (!ent.isFile() || SKIP_FILE.test(ent.name)) continue
      const ext = extOf(ent.name)
      if (!ALLOWED_EXT.has(ext)) continue          // 与上传同一套白名单（exe/svg/html 一律不进库）
      const rel = relOf(abs)
      if (known.has(rel)) continue
      const { folderId, billingTitle } = resolveTarget(dir)
      let size = 0
      let created = localStamp(new Date())
      try {
        const fst = fs.statSync(abs)
        size = fst.size || 0
        created = localStamp(fst.mtime)            // 用文件修改时间排序，别让旧文件冒充“刚上传”
      } catch {}
      execute(
        `INSERT INTO company_docs (owner_type, owner_name, category, title, file_name, file_path, ext, size, mime, note, folder_id, expires_at, billing_title, created_at)
         VALUES (?, ?, '', ?, ?, ?, ?, ?, '', '', ?, '', ?, ?)`,
        [ownerType, ownerName, displayNameOf(ent.name).slice(0, 200), ent.name.slice(0, 200), rel, ext, size, folderId, billingTitle, created]
      )
      known.add(rel)
      added++
    }
  }
  walk(base)
  if (added) {
    saveNow()
    result.added = added
    console.log(`[company-docs] 从磁盘认领 ${added} 个文件（${ownerType}/${ownerName}）`)
  }
  return result
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      const ownerType = req.query?.owner_type === 'self' ? 'self' : 'customer'
      // ⚠️ 清洗后的名字要**同时**用于目录和入库：只清洗目录会让库里存着 `../../x` 而文件夹叫别的，
      //    之后按库里的名字去查/删就对不上了（两套规则迟早漂移）。真实客户名不受影响（中文不会被改）。
      const ownerName = safeName(String(req.query?.owner_name || '').trim())
      const folderId = Number(req.query?.folder_id) || 0
      let sub = ''
      let subTitle = String(req.query?.title || '')
      if (folderId) {
        const f = queryOne('SELECT name, billing_title FROM company_doc_folders WHERE id = ? AND owner_type = ? AND owner_name = ?', [folderId, ownerType, ownerName])
        if (f) { sub = safeName(f.name); subTitle = f.billing_title || '' }
      }
      const dir = sub ? folderDir(ownerType, ownerName, subTitle, sub) : ownerDir(ownerType, ownerName)
      req._docTitle = subTitle
      try { fs.mkdirSync(dir, { recursive: true }) } catch {}
      req._docType = ownerType
      req._docOwner = ownerName
      req._docDir = dir
      req._docFolder = folderId
      cb(null, dir)
    },
    filename: (req, file, cb) => {
      const original = fixFileName(file.originalname)   // 中文文件名要还原（见 fixFileName 注释）
      const ext = extOf(original)
      const base = safeName(original.replace(/\.[^.]+$/, ''), 60)
      // 时间戳 + 4 位随机，避免同名覆盖；原名保留在前缀之后，方便肉眼认人
      const rnd = Math.random().toString(36).slice(2, 6)
      cb(null, `${stamp()}-${rnd}-${base}${ext ? '.' + ext : ''}`)
    }
  }),
  limits: { fileSize: MAX_SIZE, files: 9 },
  fileFilter: (_req, file, cb) => {
    const ext = extOf(fixFileName(file.originalname))
    if (!ALLOWED_EXT.has(ext)) {
      return cb(new Error(`不支持的文件类型 .${ext || '(无扩展名)'} —— 只收图片、PDF、Word、Excel、txt/csv`))
    }
    cb(null, true)
  }
})

/** 库里记着、磁盘上却没有（他在资源管理器里手工删了 / 挪走了）—— 界面上要说清楚，别点开才 404 */
const fileMissingOf = (rel) => {
  const s = String(rel || '')
  if (!s) return true
  try { return !fs.existsSync(absOf(s)) } catch { return true }
}

const shape = (r) => ({
  id: r.id,
  owner_type: r.owner_type,
  owner_name: r.owner_name,
  category: r.category || '',
  title: r.title || r.file_name || '',
  file_name: r.file_name || '',
  file_path: r.file_path || '',
  ext: r.ext || '',
  size: r.size || 0,
  url: `/api/company-docs/file/${String(r.file_path || '').split('/').map(encodeURIComponent).join('/')}`,
  note: r.note || '',
  billing_title: r.billing_title || '',
  folder_id: r.folder_id || 0,
  expires_at: r.expires_at || '',
  created_at: r.created_at || '',
  // is_image 只对**浏览器能直接渲染**的图片为真：HEIC/TIFF 也允许上传（iPhone 拍照/扫描件常见），
  // 但它们解不出来，界面要走「文件图标 + 用系统程序打开」，否则会显示成破图
  is_image: PREVIEWABLE_IMAGE.has(String(r.ext || '').toLowerCase()),
  // true = 库里还有这条、磁盘上文件已经没了（手工删/挪走）。界面据此提示，避免点开 404
  file_missing: fileMissingOf(r.file_path)
})

// ===== 列表：某归属下的所有资料 =====
// 每次读列表前先认领一遍磁盘上的新文件（祥哥 2026-12-04：手工丢进文件夹的文件看不见）。
// `scan=0` 可跳过（批量导出/内部调用时用，省掉扫描）。
router.get('/docs', (req, res) => {
  const ownerType = req.query.owner_type === 'self' ? 'self' : 'customer'
  const ownerName = String(req.query.owner_name || '').trim()
  if (!ownerName) return res.status(400).json({ code: 1, msg: '缺少归属名（客户名或主体名）' })
  let scan = { added: 0 }
  if (String(req.query.scan ?? '1') !== '0') {
    try { scan = scanOwnerDocs(ownerType, ownerName) }
    catch (e) { console.warn('[company-docs] 扫描磁盘失败（不影响读库）:', e.message) }
  }
  let sql = `SELECT * FROM company_docs WHERE owner_type = ? AND owner_name = ?`
  const params = [ownerType, ownerName]
  if (req.query.folder_id !== undefined) {
    sql += ' AND folder_id = ?'
    params.push(Number(req.query.folder_id) || 0)
  }
  if (req.query.title !== undefined && req.query.title !== null) {
    sql += ' AND billing_title = ?'
    params.push(String(req.query.title))
  }
  sql += ' ORDER BY created_at DESC, id DESC'
  const rows = queryAll(sql, params)
  res.json({ code: 0, data: rows.map(shape), categories: DOC_CATEGORIES, scan })
})

// ===== 显式重扫（界面上的「刷新」按钮 / 「从磁盘同步」）=====
router.post('/rescan', (req, res) => {
  try {
    const ownerType = req.body?.owner_type === 'self' ? 'self' : 'customer'
    const ownerName = String(req.body?.owner_name || '').trim()
    if (!ownerName) return res.status(400).json({ code: 1, msg: '缺少归属名' })
    const r = scanOwnerDocs(ownerType, ownerName)
    res.json({ code: 0, data: r, msg: r.added ? `从磁盘认领了 ${r.added} 个文件` : '磁盘上没有新文件' })
  } catch (e) {
    res.status(500).json({ code: 1, msg: '扫描磁盘失败: ' + e.message })
  }
})

// ===== 资料文件夹（日期+自定义）=====
const todayTag = () => {
  const d = new Date()
  const p = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
}

router.get('/folders', (req, res) => {
  try {
    const ownerType = req.query.owner_type === 'self' ? 'self' : 'customer'
    const ownerName = String(req.query.owner_name || '').trim()
    if (!ownerName) return res.status(400).json({ code: 1, msg: '缺少归属名' })
    // 先认领磁盘上的新文件，否则「N 个文件」的计数会落后于磁盘
    try { scanOwnerDocs(ownerType, ownerName) }
    catch (e) { console.warn('[company-docs] 扫描磁盘失败（不影响文件夹列表）:', e.message) }
    let folderSql = 'SELECT * FROM company_doc_folders WHERE owner_type = ? AND owner_name = ?'
    const folderParams = [ownerType, ownerName]
    const titleFilter = req.query.title !== undefined && req.query.title !== null ? String(req.query.title) : null
    if (titleFilter !== null) { folderSql += ' AND billing_title = ?'; folderParams.push(titleFilter) }
    folderSql += ' ORDER BY name DESC'
    const folders = queryAll(folderSql, folderParams)
    const statTitle = titleFilter !== null ? ' AND billing_title = ?' : ''
    const statParams = titleFilter !== null ? [ownerType, ownerName, titleFilter] : [ownerType, ownerName]
    const stats = queryAll(
      `SELECT folder_id,
              COUNT(*) AS total,
              SUM(CASE WHEN expires_at <> '' AND expires_at < date('now') THEN 1 ELSE 0 END) AS expired,
              SUM(CASE WHEN expires_at <> '' AND expires_at >= date('now') AND expires_at <= date('now','+30 day') THEN 1 ELSE 0 END) AS expiring
         FROM company_docs WHERE owner_type = ? AND owner_name = ?${statTitle}
        GROUP BY folder_id`,
      statParams
    )
    const byId = new Map(stats.map(x => [Number(x.folder_id) || 0, x]))
    const out = folders.map(f => {
      const st = byId.get(f.id) || {}
      return { id: f.id, name: f.name, created_at: f.created_at, total: st.total || 0, expired: st.expired || 0, expiring: st.expiring || 0 }
    })
    const un = byId.get(0) || {}
    res.json({
      code: 0,
      data: {
        folders: out,
        uncategorized: { id: 0, name: '未分类', total: un.total || 0, expired: un.expired || 0, expiring: un.expiring || 0 }
      }
    })
  } catch (e) {
    res.status(500).json({ code: 1, msg: '读取文件夹失败: ' + e.message })
  }
})

router.post('/folders', (req, res) => {
  try {
    const ownerType = req.body?.owner_type === 'self' ? 'self' : 'customer'
    const ownerName = String(req.body?.owner_name || '').trim()
    const raw = String(req.body?.name || '').trim()
    if (!ownerName) return res.status(400).json({ code: 1, msg: '缺少归属名' })
    const name = safeName(raw || `${todayTag()}-新文件夹`, 80)
    const title = safeName(String(req.body?.title || ''), 60)
    if (!name) return res.status(400).json({ code: 1, msg: '文件夹名不合法' })
    const exists = queryOne(
      'SELECT id FROM company_doc_folders WHERE owner_type = ? AND owner_name = ? AND name = ? AND IFNULL(title, \'\') = ?',
      [ownerType, ownerName, name, title]
    )
    if (exists) return res.status(400).json({ code: 1, msg: '文件夹「' + name + '」已存在' })
    const r = execute(
      'INSERT INTO company_doc_folders (owner_type, owner_name, name, billing_title) VALUES (?, ?, ?, ?)',
      [ownerType, ownerName, name, title]
    )
    saveNow()
    try { fs.mkdirSync(folderDir(ownerType, ownerName, title, name), { recursive: true }) } catch {}
    res.json({ code: 0, data: { id: r.lastInsertRowid, name } })
  } catch (e) {
    res.status(500).json({ code: 1, msg: '新建文件夹失败: ' + e.message })
  }
})

router.delete('/folders/:id', (req, res) => {
  try {
    const id = Number(req.params.id)
    const f = queryOne('SELECT * FROM company_doc_folders WHERE id = ?', [id])
    if (!f) return res.status(404).json({ code: 1, msg: '文件夹不存在' })
    const n = queryOne('SELECT COUNT(*) AS c FROM company_docs WHERE folder_id = ?', [id])?.c || 0
    if (n > 0) return res.status(400).json({ code: 1, msg: '文件夹里还有文件，先删文件' })
    execute('DELETE FROM company_doc_folders WHERE id = ?', [id])
    saveNow()
    try {
      const dir = folderDir(f.owner_type, f.owner_name, f.billing_title, f.name)
      if (fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmdirSync(dir)
    } catch {}
    res.json({ code: 0 })
  } catch (e) {
    res.status(500).json({ code: 1, msg: '删除文件夹失败: ' + e.message })
  }
})

// ===== 单个文件设置过期时间（体系证书年审）=====
router.post('/docs/:id/expiry', (req, res) => {
  try {
    const id = Number(req.params.id)
    const row = queryOne('SELECT * FROM company_docs WHERE id = ?', [id])
    if (!row) return res.status(404).json({ code: 1, msg: '资料不存在' })
    const v = String(req.body?.expires_at || '').trim()
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return res.status(400).json({ code: 1, msg: '日期格式应为 YYYY-MM-DD' })
    execute('UPDATE company_docs SET expires_at = ? WHERE id = ?', [v, id])
    saveNow()
    res.json({ code: 0, data: { id, expires_at: v } })
  } catch (e) {
    res.status(500).json({ code: 1, msg: '保存过期时间失败: ' + e.message })
  }
})

// ===== 文件夹重命名（磁盘目录 + 库里 file_path 一起改）=====
router.post('/folders/:id/rename', (req, res) => {
  try {
    const id = Number(req.params.id)
    const f = queryOne('SELECT * FROM company_doc_folders WHERE id = ?', [id])
    if (!f) return res.status(404).json({ code: 1, msg: '文件夹不存在' })
    const name = safeName(String(req.body?.name || '').trim(), 80)
    if (!name) return res.status(400).json({ code: 1, msg: '文件夹名不合法' })
    if (name === f.name) return res.json({ code: 0, data: { id, name } })
    const dup = queryOne(
      'SELECT id FROM company_doc_folders WHERE owner_type = ? AND owner_name = ? AND name = ? AND IFNULL(billing_title, \'\') = ? AND id <> ?',
      [f.owner_type, f.owner_name, name, f.billing_title || '', id]
    )
    if (dup) return res.status(400).json({ code: 1, msg: '已经有同名文件夹了' })

    const oldDir = folderDir(f.owner_type, f.owner_name, f.billing_title, f.name)
    const newDir = folderDir(f.owner_type, f.owner_name, f.billing_title, name)
    if (fs.existsSync(newDir)) return res.status(400).json({ code: 1, msg: '磁盘上已有同名文件夹' })
    if (fs.existsSync(oldDir)) {
      try { fs.renameSync(oldDir, newDir) }
      catch (e) { return res.status(500).json({ code: 1, msg: '改名失败（文件可能被占用）: ' + e.message }) }
    }

    execute('UPDATE company_doc_folders SET name = ? WHERE id = ?', [name, id])
    // 文件夹里每个文件的相对路径也要跟着改
    const docs = queryAll('SELECT id, file_path FROM company_docs WHERE folder_id = ?', [id])
    for (const d of docs) {
      const absOld = absOf(d.file_path)
      const relNew = relOf(path.join(newDir, path.basename(absOld)))
      execute('UPDATE company_docs SET file_path = ? WHERE id = ?', [relNew, d.id])
    }
    saveNow()
    res.json({ code: 0, data: { id, name } })
  } catch (e) {
    res.status(500).json({ code: 1, msg: '重命名失败: ' + e.message })
  }
})

// ===== 文件移动到别的文件夹（folder_id=0 → 未分类）=====
router.post('/docs/:id/move', (req, res) => {
  try {
    const id = Number(req.params.id)
    const doc = queryOne('SELECT * FROM company_docs WHERE id = ?', [id])
    if (!doc) return res.status(404).json({ code: 1, msg: '资料不存在' })
    const targetId = Number(req.body?.folder_id) || 0
    if (targetId === Number(doc.folder_id || 0)) return res.json({ code: 0, data: { id } })
    let targetName = ''
    let targetTitle = ''
    if (targetId) {
      const tf = queryOne('SELECT * FROM company_doc_folders WHERE id = ?', [targetId])
      if (!tf) return res.status(404).json({ code: 1, msg: '目标文件夹不存在' })
      if (tf.owner_type !== doc.owner_type || tf.owner_name !== doc.owner_name) {
        return res.status(400).json({ code: 1, msg: '不能移到别的客户/主体的文件夹' })
      }
      targetName = tf.name
      targetTitle = tf.billing_title || ''
    }
    const absOld = absOf(doc.file_path)
    if (!fs.existsSync(absOld)) return res.status(404).json({ code: 1, msg: '文件不存在（可能被手工删了）' })
    const targetDir = targetName ? folderDir(doc.owner_type, doc.owner_name, targetTitle, targetName) : ownerDir(doc.owner_type, doc.owner_name)
    fs.mkdirSync(targetDir, { recursive: true })
    let dest = path.join(targetDir, path.basename(absOld))
    const ext = path.extname(dest); const stem = path.basename(dest, ext)
    let i = 1
    while (fs.existsSync(dest)) dest = path.join(targetDir, `${stem}_${i++}${ext}`)
    try { fs.renameSync(absOld, dest) }
    catch (e) { return res.status(500).json({ code: 1, msg: '移动失败（文件可能被占用）: ' + e.message }) }
    execute('UPDATE company_docs SET folder_id = ?, file_path = ? WHERE id = ?', [targetId, relOf(dest), id])
    saveNow()
    res.json({ code: 0, data: { id, folder_id: targetId } })
  } catch (e) {
    res.status(500).json({ code: 1, msg: '移动失败: ' + e.message })
  }
})

// ===== 上传（可多文件；归属与分类走 query）=====
router.post('/upload', upload.array('files', 9), (req, res) => {
  if (!req.files || !req.files.length) return res.status(400).json({ code: 1, msg: '请选择文件' })
  const category = safeName(req.query?.category || '', 20)
  const note = String(req.query?.note || '').slice(0, 200)
  const out = []
  for (const f of req.files) {
    const original = fixFileName(f.originalname)   // 中文文件名还原（同上）
    const ext = extOf(original)
    const r = execute(
      `INSERT INTO company_docs (owner_type, owner_name, category, title, file_name, file_path, ext, size, mime, note, folder_id, expires_at, billing_title)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [req._docType, req._docOwner, category, original.slice(0, 200), original.slice(0, 200),
       relOf(f.path), ext, f.size || 0, f.mimetype || '', note,
       Number(req.query?.folder_id) || 0, String(req.query?.expires_at || '').slice(0, 10), req._docTitle || '']
    )
    out.push(shape(queryOne('SELECT * FROM company_docs WHERE id = ?', [r.lastInsertRowid])))
  }
  saveNow()
  res.json({ code: 0, data: out, msg: `已上传 ${out.length} 个文件` })
})

// ===== 删除（先删库、再删文件）=====
router.delete('/docs/:id', (req, res) => {
  const id = Number(req.params.id)
  const row = queryOne('SELECT * FROM company_docs WHERE id = ?', [id])
  if (!row) return res.status(404).json({ code: 1, msg: '资料不存在' })
  execute('DELETE FROM company_docs WHERE id = ?', [id])
  saveNow()
  // 文件删不掉（被占用/已手工删）不算失败：库里已经没有它了，界面不会再显示
  try { fs.unlinkSync(absOf(row.file_path)) } catch (e) { console.warn('[company-docs] 文件删除失败（不影响列表）:', e.message) }
  res.json({ code: 0, msg: '已删除' })
})

// ===== 复制文件到系统剪贴板（粘到微信就是文件）=====
router.post('/copy', async (req, res) => {
  try {
    const row = queryOne('SELECT * FROM company_docs WHERE id = ?', [Number(req.body?.id)])
    if (!row) return res.status(404).json({ code: 1, msg: '资料不存在' })
    const abs = absOf(row.file_path)
    if (!fs.existsSync(abs)) return res.status(404).json({ code: 1, msg: '文件不存在（可能被手工删了）' })
    await copyFileToClipboard(abs)
    res.json({ code: 0, data: { file_name: row.file_name } })
  } catch (e) {
    res.status(500).json({ code: 1, msg: '复制失败: ' + (e.message || '未知错误') })
  }
})

// ===== 在资源管理器里定位文件 =====
router.post('/open', (req, res) => {
  try {
    const row = queryOne('SELECT * FROM company_docs WHERE id = ?', [Number(req.body?.id)])
    if (!row) return res.status(404).json({ code: 1, msg: '资料不存在' })
    const abs = absOf(row.file_path)
    if (!fs.existsSync(abs)) return res.status(404).json({ code: 1, msg: '文件不存在' })
    if (process.platform === 'win32') execFile('explorer.exe', [`/select,${abs}`], () => {})
    res.json({ code: 0 })
  } catch (e) {
    res.status(500).json({ code: 1, msg: '打开失败: ' + (e.message || '未知错误') })
  }
})

// ===== 汇总：自己公司主体（含各自资料数）+ 有哪些客户存过资料 =====
router.get('/summary', (_req, res) => {
  const companies = queryAll(`SELECT * FROM company_profiles ORDER BY is_default DESC, id`)
  const selfCounts = new Map(
    queryAll(`SELECT owner_name, COUNT(*) AS c FROM company_docs WHERE owner_type = 'self' GROUP BY owner_name`)
      .map(r => [r.owner_name, r.c])
  )
  const customers = queryAll(
    `SELECT owner_name, COUNT(*) AS c, MAX(created_at) AS latest_at FROM company_docs
      WHERE owner_type = 'customer' GROUP BY owner_name ORDER BY latest_at DESC`
  )
  res.json({
    code: 0,
    data: {
      companies: companies.map(c => ({ ...c, doc_count: selfCounts.get(c.name) || 0 })),
      customers: customers.map(r => ({ name: r.owner_name, doc_count: r.c, latest_at: r.latest_at || '' })),
      total: queryOne('SELECT COUNT(*) AS c FROM company_docs')?.c || 0,
      categories: DOC_CATEGORIES,
      allowed_ext: [...ALLOWED_EXT],      max_size_mb: Math.round(MAX_SIZE / 1024 / 1024)
    }
  })
})

// ===== 自己公司主体（多家抬头）=====
function normalizeCompany(b = {}) {
  const name = String(b.name || '').trim().slice(0, 60)
  if (!name) return { error: '主体名称不能为空' }
  return {
    data: {
      name,
      tax_no: String(b.tax_no || '').trim().slice(0, 40),
      address: String(b.address || '').trim().slice(0, 120),
      phone: String(b.phone || '').trim().slice(0, 60),
      bank: String(b.bank || '').trim().slice(0, 80),
      account: String(b.account || '').trim().slice(0, 60),
      remark: String(b.remark || '').trim().slice(0, 300),
      is_default: b.is_default ? 1 : 0
    }
  }
}

router.get('/companies', (_req, res) => {
  res.json({ code: 0, data: queryAll('SELECT * FROM company_profiles ORDER BY is_default DESC, id') })
})

router.post('/companies', (req, res) => {
  const { data, error } = normalizeCompany(req.body || {})
  if (error) return res.status(400).json({ code: 1, msg: error })
  // 设为默认时把别的取消掉（「默认」只能有一个，否则开票时不知道该用哪套）
  if (data.is_default) execute('UPDATE company_profiles SET is_default = 0')
  execute(
    `INSERT INTO company_profiles (name, tax_no, address, phone, bank, account, remark, is_default, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'))
     ON CONFLICT(name) DO UPDATE SET
       tax_no = excluded.tax_no, address = excluded.address, phone = excluded.phone,
       bank = excluded.bank, account = excluded.account, remark = excluded.remark,
       is_default = excluded.is_default, updated_at = excluded.updated_at`,
    [data.name, data.tax_no, data.address, data.phone, data.bank, data.account, data.remark, data.is_default]
  )
  saveNow()
  res.json({ code: 0, data: queryOne('SELECT * FROM company_profiles WHERE name = ?', [data.name]), msg: '已保存' })
})

router.delete('/companies/:id', (req, res) => {
  const id = Number(req.params.id)
  const row = queryOne('SELECT * FROM company_profiles WHERE id = ?', [id])
  if (!row) return res.status(404).json({ code: 1, msg: '主体不存在' })
  // 有资料就拦住：删主体不会删资料，会留下一堆没主的文件（界面上再也找不到）
  const c = queryOne(`SELECT COUNT(*) AS c FROM company_docs WHERE owner_type = 'self' AND owner_name = ?`, [row.name])?.c || 0
  if (c > 0) return res.status(409).json({ code: 1, msg: `「${row.name}」名下还有 ${c} 份资料，请先删掉资料再删主体（否则文件会变成没人认领的孤儿）` })
  execute('DELETE FROM company_profiles WHERE id = ?', [id])
  saveNow()
  res.json({ code: 0, msg: '已删除' })
})

export default router
