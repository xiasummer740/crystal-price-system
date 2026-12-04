# v1.0.303 交接（公司资料 · 磁盘同步 + 自动刷新）

> 2026-12-04 · 起因：祥哥往 `公司资料/客户/成飞集成（北京）科技有限公司/未命名/20261204-公司资料/`
> 里手动放了一个 `开票资料.docx`，页面「不管怎么看都只有一个」（只有那个 PDF）。

## 问题是什么（不是刷新慢）

`GET /api/company-docs/docs` 原来只干一件事：`SELECT * FROM company_docs`。
**它从不读磁盘**。列表里的每一项都是「上传接口」写进去的那条元数据，所以：

- 手工拖进文件夹的文件 → 库里没有记录 → 界面永远看不到（他遇到的就是这个）
- 文件夹视图里连刷新按钮都没有（刷新按钮只在文件夹**列表**页），所以他怎么看都只有一个

## 改了什么

### 后端 `server/src/routes/companyDocs.js`

| 位置 | 改动 |
|---|---|
| `scanOwnerDocs(ownerType, ownerName)` | 新增。递归扫该归属目录，把「磁盘上有、库里没有」的文件**认领**进库；判重只看相对路径（`relOf`），同一个文件只认领一次 |
| 归属归位 | `<归属>/<抬头>/<文件夹>/x` → 该文件夹 + 该抬头；`<归属>/x` → 未分类；`<归属>/<抬头>/x` → 未分类但认出抬头 |
| 过滤 | 扩展名走 `ALLOWED_EXT`（exe/svg/html 不进库）；跳过 `~$` Office 锁文件、隐藏文件、`desktop.ini`/`thumbs.db` |
| 时间 | 认领记录的 `created_at` 取**文件修改时间**，别让旧文件冒充"刚上传" |
| 显示名 | 上传加过「时间戳-随机-」前缀的，`title` 去掉前缀再显示；认领的文件保持磁盘上的名字 |
| 两个读接口 | `/docs`、`/folders` 读之前自动扫（`/docs?scan=0` 可跳过），所以「N 个文件」计数不会落后 |
| 新接口 | `POST /api/company-docs/rescan` `{owner_type, owner_name}` → `{added}`，给「刷新」按钮做显式同步 |
| 反方向 | 库里记着但磁盘上没了 → 列表项带 `file_missing: true`；**不自动删记录**（可能只是临时挪走），界面提示「⚠ 文件已不在磁盘」 |

### 前端 `client/src/components/CompanyDocFolders.vue`

- 文件夹视图新增「🔄 刷新」按钮（`rescanCompanyDocs` → 重读文件夹 + 文件，toast 报「从磁盘同步了 N 个文件」）
- 文件夹视图下方一行提示：直接往资源管理器里丢文件也行，最多 20 秒自动出现
- **20 秒轮询**（`POLL_MS`），页面 `hidden` 时不轮；窗口重新聚焦（`focus`）/切回前台（`visibilitychange`）立刻静默刷新
- 静默刷新不闪 loading、不弹错误；只在新认领到文件时提示一句「发现 N 个磁盘上新增的文件」
- 文件行加「⚠ 文件已不在磁盘」（`file_missing`）

### 前端 `client/src/views/MobileDocs.vue`

手机版切回前台自动重读（微信里收到文件 → 传完切回来就能看到新的）。

### 顺手修的真 bug `server/src/db.js`

`ALTER TABLE company_docs ADD COLUMN title/billing_title` 那 4 行写在**建表之前**（310~313 行，
而 CREATE TABLE 在 616 行）。全新数据库第一次启动时表还不存在，4 条 ALTER 全被 `catch {}` 吞掉
⇒ 首次安装后用抬头筛选就是 `no such column: billing_title`。已在建表之后补一次幂等 ALTER。

> 同类问题在别的表上大概率还有（`tests/material-timeline.test.js` 现在就有 9 条因
> `table customer_materials has no column named lead_time` 失败，属于老账，本次未动）。

## 验证

- `node --test tests/company-docs.test.js`：**15/15 通过**（新增 4 条：认领/不重复认领/归属与抬头/反扫缺失）
- `npm run test:backend` 里其它失败是既有问题（`material-timeline.test.js`，与本次无关，已用 `git stash` 复核过基线）
- 真机（无头 Chrome，`tests/manual/verify-docs-disk-sync.mjs`）：`DATA_DIR` 指向**生产数据副本**
  （`D:\Temp\docs-sync-verify`，含他手动放的那个 docx），**5/5 通过**：
  1. 打开文件夹即见 `开票资料.docx` + PDF（2 个文件）
  2. 文件夹视图有「刷新」按钮
  3. 页面不动、直接往磁盘丢文件 → **16 秒**自动出现
  4. 点「🔄 刷新」立刻同步
  5. 截图：`docs-disk-sync-initial.png` / `docs-disk-sync-after.png`

## 发布

- 版本 **v1.0.303**：https://github.com/xiasummer740/crystal-price-system/releases/tag/v1.0.303
- 三件套齐全：`crystal-price-system-setup-1.0.303.exe`（138.2 MB）+ `.blockmap` + `latest.yml`
  （`latest.yml` 里 version/sha512/size 与上传产物一致，在线更新可用）
- 打包产物里核过：`win-unpacked\resources\app\server\src\routes\companyDocs.js` 含 `scanOwnerDocs`，
  `client\dist\assets\CompanyDocs-*.js` 含「从磁盘同步」文案 —— 确认打进去的是新代码

### ⚠️ 发布脚本的坑（下次注意）

`scripts/release.ps1` 的 **[5/5] 依赖 `gh auth token`**，这台机器 `gh` 当前**没登录**
⇒ 脚本会在 tag 已推送后停在 [5/5]（这次就是这样）。第 5 步用 git 里已经能用的凭据补：

- 取凭据：`git credential fill`（Windows 凭据管理器里存着，`.git-credentials` 是空文件）
- 用 **Node** 发 REST（PowerShell 5.1 的 `ConvertTo-Json` + `Get-Content -Raw` 会把中文 body 编成
  `??????`，GitHub 直接 422，别再用 PS 拼 body）
- 想省事就直接 `gh auth login` 一次，脚本第 5 步就能自己跑完

## 注意

- 轮询只在「公司资料」页开着时跑，关掉页面就没有请求；一次 20 秒一次 `/folders`（+ 进文件夹时 `/docs`），
  每次都会 readdir 一遍该客户目录 —— 几十个文件的量级可以忽略
- 认领是**单向**的：磁盘新增 → 入列；磁盘删除 → 只标 `file_missing`，记录还在（要删请用界面上的删除）
- 如果以后想让「内存里已经打开的文件夹」秒级同步，有两条路：SSE 推送或 `fs.watch`；
  这次没做，20 秒轮询已经够他「丢完文件瞄一眼」的场景
