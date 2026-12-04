/**
 * 「公司资料」磁盘同步 + 自动刷新 —— 真机端到端验证（无头 Chrome）
 *
 * 背景（祥哥 2026-12-04）：他往 20261204-公司资料 里手动丢了一个 开票资料.docx，
 * 页面永远只显示那一个 PDF。根因：列表只读库、不读磁盘；而且文件夹视图里连刷新按钮都没有。
 *
 * 这个脚本钉住三件事：
 *   ① 打开文件夹时，磁盘上已经有的 docx 能看见（后端扫描认领）
 *   ② 页面开着不动，再往磁盘丢一个文件 → 20 秒内自己出现（轮询）
 *   ③ 「🔄 刷新」按钮立刻同步
 *
 * 用法（先起一个 DATA_DIR 指向沙箱副本的服务端）：
 *   DATA_DIR=D:\Temp\docs-sync-verify PORT=4290 node server/src/index.js
 *   node tests/manual/verify-docs-disk-sync.mjs
 */
import { chromium } from 'playwright'
import fs from 'fs'
import path from 'path'

const BASE = process.env.BASE_URL || 'http://127.0.0.1:4290'
const DATA_DIR = process.env.DATA_DIR || 'D:\\Temp\\docs-sync-verify'
const CUST = '成飞集成（北京）科技有限公司'
const FOLDER = '20261204-公司资料'
const folderDir = path.join(DATA_DIR, '公司资料', '客户', CUST, '未命名', FOLDER)

const results = []
const check = (name, ok, extra = '') => {
  results.push({ name, ok, extra })
  console.log(`${ok ? '✅' : '❌'} ${name}${extra ? '  ⟶ ' + extra : ''}`)
}

const run = async () => {
  if (!fs.existsSync(folderDir)) throw new Error('沙箱目录不存在：' + folderDir)
  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chrome' })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.on('pageerror', e => console.log('[page error]', e.message))

  await page.goto(`${BASE}/#/company-docs`, { waitUntil: 'networkidle' })

  // 选中客户
  await page.getByText(CUST, { exact: true }).first().click()
  await page.waitForTimeout(800)

  // 打开文件夹
  await page.getByText(FOLDER, { exact: false }).first().click()
  await page.waitForTimeout(1200)

  const rows = await page.locator('.cdf-file').count()
  const titles = await page.locator('.cdf-title').allInnerTexts()
  check('文件夹里能看到磁盘上手动放的 开票资料.docx', titles.some(t => t.includes('开票资料.docx')), JSON.stringify(titles))
  check('PDF 和 docx 都在（2 个文件）', rows === 2, `rows=${rows}`)
  check('文件夹视图有「刷新」按钮', await page.locator('.cdf-btn', { hasText: '刷新' }).count() > 0)

  await page.screenshot({ path: path.join(process.cwd(), 'docs-disk-sync-initial.png') })

  // ① 页面别动，直接往磁盘丢一个新文件，等轮询自己发现
  const late = path.join(folderDir, '自动出现测试.txt')
  fs.writeFileSync(late, 'hello')
  const t0 = Date.now()
  let appeared = false
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(1000)
    const ts = await page.locator('.cdf-title').allInnerTexts()
    if (ts.some(t => t.includes('自动出现测试.txt'))) { appeared = true; break }
  }
  check('页面开着不动，20 秒内自动出现磁盘新增文件', appeared, `${Math.round((Date.now() - t0) / 1000)}s`)

  // ② 再丢一个，用「刷新」立刻同步
  fs.writeFileSync(path.join(folderDir, '手动刷新测试.txt'), 'hi')
  await page.locator('.cdf-btn', { hasText: '刷新' }).first().click()
  await page.waitForTimeout(1500)
  const after = await page.locator('.cdf-title').allInnerTexts()
  check('点「🔄 刷新」立刻同步到新文件', after.some(t => t.includes('手动刷新测试.txt')), JSON.stringify(after.length))

  await page.screenshot({ path: path.join(process.cwd(), 'docs-disk-sync-after.png') })

  // 清理测试文件（别把垃圾留在沙箱里）
  for (const f of ['自动出现测试.txt', '手动刷新测试.txt']) { try { fs.unlinkSync(path.join(folderDir, f)) } catch {} }

  await browser.close()
  const bad = results.filter(r => !r.ok)
  console.log(`\n================ ${results.length - bad.length}/${results.length} 通过 ================`)
  if (bad.length) process.exitCode = 1
}

run().catch(e => { console.error(e); process.exit(2) })
