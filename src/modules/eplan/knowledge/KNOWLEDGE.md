# EPLAN 绘图自动化 · 经验与操作手册

这是一份按关键词检索的经验/操作手册，收的是「怎么把图画出来、画错了怎么查、环境断了怎么恢复」这类能直接照做的经验。
用法：先用现象词、错误码或工具名去匹配各条目标题下的 `关键词:` 行，再读该条目正文；表格给判断，代码块给可以直接抄的调用。
条目按主题划分，同一件事只出现在一个条目里。

## 环境自检：一次看全六个状态字段

关键词: 环境自检, workspace status, ready, currentProject, windowTitle, visiblePage, openProjects, symbolLibraries, 就绪判断, 打开项目

`workspace {"action":"status"}` 只回六项事实，没有别的状态位：

| 字段 | 含义 |
|---|---|
| `ready` | 布尔。等于 `true` 才算能用；EPLAN 连着但没加载项目时也是 `false` |
| `currentProject` | 当前项目对象（名称、路径、页数、是否锁定、是否只读），没有项目时为 null |
| `windowTitle` | EPLAN 窗口标题原文，跳页有没有生效靠它判断 |
| `visiblePage` | 从标题里解析出来的当前页名 |
| `openProjects` | 已打开的项目列表 |
| `symbolLibraries` | 可用的符号库名 |

- `ready:false` 时返回里会带 `nextSteps`：先 `workspace {"action":"launch"}` 拉起 EPLAN 并等它就绪（最多 60 秒），然后等 30~60 秒再看一次状态；EPLAN 只有加载了项目才会 `ready`，最后一步是 `workspace {"action":"open_project"}`。
- `ready` 不会因为再调一次 `status` 而改变，重复调用只是在空耗轮次。
- 开工要一次拿全环境（项目、页清单、当前页、锁定、操作台账）就用 `brief`，比把 `status` 和 `list_pages` 各调一遍省。

## workspace 的 action 与必填参数：present 必须带 page

关键词: workspace, present, page, BAD_ARGUMENT, 缺少必填参数, action, 必填项, wait, jobId, claim, release, open_page

`workspace` 缺必填参数时一律回 `BAD_ARGUMENT`，message 直接写缺了哪个：

`{"ok":false,"code":"BAD_ARGUMENT","message":"action=\"present\" 缺少必填参数：page。"}`

| action | 必填 | 用途 |
|---|---|---|
| `present` | **`page`** | 切页 + 出图，开工第一步 |
| `open_page` | `page` | 只切页，不提窗口 |
| `wait` | `jobId` | 取 present / export 的结果 |
| `claim` / `release` | `project` + `page` | 占位 |
| `plan_get` / `plan_put` | `project` | 页台账 |
| `open_project` | `name` 或 `path` | 打开项目 |
| `create_project` | `name` | 新建项目 |

- `brief` / `focus` / `status` / `list_pages` / `launch` / `follow` 没有必填参数，直接调就行。
- `present` 不带 `page` 是第 1 步最常见的白烧：页名从开工注入的页清单或 `brief` 的 `pages` 里拿。
- `present` 的选项放在 `present:{width, theme, wait, waitMs}` 里；`wait:false` 立刻回 `jobId`，再用 `workspace{action:"wait", jobId}` 取。

## brief 的 locks 是对象，键是页名

关键词: locks, brief, 锁定, 占位, 被占用, owner, mcp:, lock.json, claim, release, CLAIMED, PAGE_LOCKED, force, 台账

`brief` 的 `locks` 是**对象**（页名 → 占用者），不是数组；没有占用时是 `{}`：

`"locks": {"=EB3+ET1/1": {"owner": "mcp:3512", "at": "2026-11-24T06:32:50.197Z"}}`

- 取页名用 `Object.keys(locks)`，取占用者用 `locks[page].owner`。当数组用（`.length`、`[0]`）一定拿不到东西。
- `owner` 的形态是 `mcp:<进程号>`：工具服务重启后进程号就变了，上一次会话留下的占位看起来就是「别人占着」。
- 两种有效期：`claim` 的占位 6 小时，改页 / 删页的门只看 20 分钟内还活着的占位。看 `at` 判断是不是过期残留。
- 确认那个会话真结束了就传 `force:true` 接手，否则换一页。撞占位回 `CLAIMED`（改页 / 删页）或 `PAGE_LOCKED`（claim）。
- 某页出现在 `locks` 里只说明有人记过占位，不代表这页坏了；不要为了「清锁」去重画。

## 最短开工路径：六步出第一张图

关键词: 开工, 第一张图, 起步, 从零开始, 画图顺序, 最短路径, 赶紧画, 六步, present 之后, 卡住不动

从零到一张能看的图就六步，不要自己开分支：

```text
1) workspace{action:"present", page:"<页名>"}      看现状；页名来自开工注入的页清单
2) page_inspect{format:"structure", page:"<页名>"} 默认 view=summary，先看清有什么
3) page_create{page:"=EB3+ET1/2", nodes:[...], texts:[...], grid:4}   没有合适的页才新建
4) page_edit{action:"insert_symbol", page:"<页名>", insert:{symbol:"FA3", library:"GB_symbol", at:[60,200], deviceTag:"-QF1"}}
5) validate{page:"<页名>"}                          交付前必跑
6) page_inspect{format:"image", page:"<页名>", width:2000}            出图核对
```

- 第 1 步就出图：`present` 把「切页 + 出图」一次做完，返回里带 `imagePath`。
- 第 3 步可以省：要画的页已经存在就直接插元件，`page_create` 只在没有页时用；`append:true` 是往已有页上加。
- 每一步都要有产出。「查到了什么」不算产出，「页上多了一个对象 / 多了一张图」才算。
- 顺序写死就不要再挑：先 present 看图，再建页 / 插元件，最后 validate + 出图核对。

## 不要这样做：33 步 0 张图的失败模式

关键词: 反面教材, 不要这样做, 空参数试探, 试探 schema, 反复调 brief, 用户催, 无限查手册, 33 步, 白烧轮次, 效率

一次真实会话跑了 33 步，**0 张图、0 个新页**，时间全花在「查环境 → 空参数试 schema → 三档 view 来回对比 → 再查手册」。四条反模式：

| 反模式 | 当时的样子 | 改成 |
|---|---|---|
| 故意传空参数探 schema | 传 `{}` 看报什么，再补一个字段重试 | 必填项和参数名就在工具描述和本手册里，读一次比试三次快 |
| 反复调 brief / focus 确认环境 | 同一件事 brief 三遍、换 focus 的模式看结果 | 开工注入和第一次 brief 就是全部答案，重复调用不改变 `ready` |
| 用户催了还不动手 | 用户说「你倒是看图画啊」，下一步又去搜资料 | 下一步必须是 `present` 出图或 `page_create` 建页 |
| 手册查不到就无限查 | 换个词继续搜四五轮 | 两次没命中就按「最短开工路径」先画，画出来再回头查 |

- 自检节拍：每 3 步问一句「这三步里有没有多出一张图或一个页」。答案是「没有」就立刻换动作，不要再解释。
- 环境事实只有两个来源：开工注入（已经给过）和 `brief`（一次就够）。两者都给不出的，才是真故障。
- 用户催的时候顺序是**先落一笔能跑的，再改好看**：先建页插一个元件、先出一张图，都比继续侦察有用。

## 错误码对照：先读码，再动手

关键词: 错误码, EPLAN_NOT_RUNNING, HOST_NOT_INSTALLED, EPLAN_BLOCKED_BY_DIALOG, EPLAN_TIMEOUT, PAGE_OPEN_FAILED, NO_PROJECT, PROJECT_READONLY, 失败处理, 重试

工具失败时返回 `{ok:false, code, message}`。同一个调用第二次通常还是同样的失败，按码处理比重试有效：

| 错误码 | 含义 | 处理 |
|---|---|---|
| `EPLAN_NOT_RUNNING` | EPLAN 没开 | 打开 EPLAN 并载入项目；或 `workspace {"action":"launch"}` 让工具自己拉起 |
| `HOST_NOT_INSTALLED` | 引导脚本没注册（EPLAN 里找不到运行动作） | 重跑 `node setup.mjs` 完成注册，这一步要在 EPLAN 里做 |
| `EPLAN_BLOCKED_BY_DIALOG` | 被模态对话框挡住 | 请用户点掉对话框再说一声；message 里写了框的标题 |
| `EPLAN_TIMEOUT` | 等满超时且确认没有对话框 | 按 message 给的日志路径查引导脚本日志与 EPLAN 日志 |
| `NO_PROJECT` | EPLAN 里没开项目 | `workspace {"action":"open_project"}` 指定项目 |
| `PROJECT_NOT_OPEN` | 指定的项目没打开 | 先 `open_project`；`project` 参数只认已打开的项目 |
| `PROJECT_READONLY` | 项目只读，只有写操作被拒（`page_inspect`/`validate`/`export`/`symbol_catalog` 等读与 dryRun 仍可用） | 换项目、请用户取消只读，或只做查看/校验/导出 |
| `PAGE_NOT_FOUND` | 页名不对 | `workspace {"action":"list_pages"}` 列出现有页名再填 |
| `PAGE_EXISTS` | 页已存在 | 换页号；要接着往上画就传 `append=true` |
| `BAD_PAGE_NAME` | 页名格式错 | 改写成 `=高层功能+安装位置/页号` |
| `SYMBOL_NOT_FOUND` | 符号名写错 | `symbol_catalog {"action":"search"}` 查真实名字 |
| `LIBRARY_NOT_FOUND` | 库名不对 | 看 `workspace {"action":"status"}` 返回的 `symbolLibraries` |
| `ACTION_MISSING` | 这个 EPLAN 版本里没有该动作 | 功能不可用，如实说明 |
| `PAGE_OPEN_FAILED` | 跳页动作执行失败 | 动作层面的失败，重试无效；见「切页」条目 |
| `BRIDGE_MISSING` / `BRIDGE_EXITED` | 本机没编出 `EplanBridge.exe` / 它中途退出 | 重跑 `node setup.mjs`；中途退出多半是本机 EPLAN 版本 API 不匹配，看 stderr |
| `BAD_LAYOUT` | 布局引用写错 | 报错文本里已列出可用名，照改即可；见「布局引用」条目 |

## 安装与换机器：必须在本机编译

关键词: 安装, 换机器, setup.mjs, 重新编译, 注册引导脚本, 编译报错, 部署, CS0246, MissingMethodException, eplan.config.json

前提：Windows 10/11、EPLAN Electric P8 2.9 且开启 Remoting（现装版本默认开，监听 49152）、.NET Framework 4.x 自带的 `csc.exe`（不需要装 SDK）、Node.js 20+。

```powershell
dsh plugin --profile desktop add github:monta-6969/dsh-eplan
node node_modules/dsh-eplan/setup.mjs        # 打印「全部就绪」即成功
```

- `setup.mjs` 依次做五件事：找 EPLAN（注册表 + 常见盘符）、查编译环境、写 `%LOCALAPPDATA%\eplan-mcp\eplan.config.json`、在本机编译、注册引导脚本并跑一次自检。
- 注册和自检都在 EPLAN 里做：EPLAN 没开时脚本会提示并正常退出，配置和编译两步仍然生效，打开 EPLAN 后再跑一次即可。
- 编译产物必须本机生成：它引用本机 EPLAN 的程序集，2.9 和 2.10 的 API 不同，拷别的机器编好的 DLL 会 `MissingMethodException`。包里不带任何 `.dll`/`.exe`，换机器、升级包之后都要重跑一次。
- 改过编译方向的重新编译顺序：
  ```powershell
  powershell -File native\host\build.ps1             # 产出带 ticks 的新文件
  powershell -File native\script\prepare-install.ps1 # 重新生成引导脚本
  ```
  编译产物是热重载的（每次调用扫目录取最新），EPLAN 不用重启；引导脚本本身换了文件名才强制重编译，同路径会复用旧结果。
- `native/script/verify-bootstrap.ps1` 用与 EPLAN 完全相同的引用集预编译一遍引导脚本，把 `CS0234` 那类错误提前抓出来；改脚本后先跑它。
- 验证可用性：`node node_modules/dsh-eplan/test/smoke-all.mjs`（只读，不碰图），加 `--write` 再连写入一起查。`manual` 一项因为没给文件而跳过，不算失败。
- 找不到 EPLAN、编译报 `CS0246`、`RegisterScript` 返回 false，都是本机环境问题：手写 `eplan.config.json` 的 `eplanExe`、按报错里的类型名改编译目标、或检查脚本目录是否有写权限。

## 同一时间只用一个 EPLAN 会话

关键词: 多实例, 会话冲突, 硬件错误, 两个 EPLAN, 重复启动, launch, force, 项目锁

- 同一时间只用一个 EPLAN 会话，多开会互相抢同一套项目资源。
- 两个 EPLAN 同时挂同一个项目和数据目录时，两边会轮流弹「硬件错误:存储器访问受阻」，谁都干不了活。
- `workspace {"action":"launch"}` 在已经 `ready` 时不会重复起，只会回报「已经在跑」；确实要再起一个实例才传 `force:true`。
- 「探测不到」不等于「没在跑」：本机已经有 EPLAN 时，等 30~60 秒再查一次，比再起一个划算得多。

## 手动排障：直接喂一行 JSON 给 EplanBridge.exe

关键词: 手动排障, EplanBridge.exe, JSON, 直连, 定位断点, 参数不生效, 命令行, status 探针

怀疑参数没传到、或想确认某一步通不通时，绕开工具层直接问，几百毫秒一轮：

```powershell
'{"id":1,"op":"status","args":{}}' | native\bridge\bin\EplanBridge.exe
```

- 这条通了，说明本机 EPLAN 侧的连接、读写、渲染都是好的，问题在参数传递那一侧；不通就先修环境。
- `op` 用对应的底层操作名（`status`、`pages`、`inspect`、`look`、`page_open` 等），`args` 就是工具参数的原文。
- 这是判断「参数丢了」和「功能真坏了」最省事的办法：同样的参数两边走一遍，结果不一样就锁定了范围。

## 调用超时、一直不返回

关键词: 超时, 卡死, 不返回, 模态框, 系统信息, EPLAN_BLOCKED_BY_DIALOG, EPLAN_TIMEOUT, 主线程被占

最可能的原因：EPLAN 上压着一个模态对话框，它占住主线程，所有调用一起挂死。

- 发请求前会先枚举 EPLAN 的对话框窗口，挡住了就直接返回 `EPLAN_BLOCKED_BY_DIALOG`，message 里带框的标题（最常见是启动时的「系统信息」）。
- 有标准答案的已知框（检查相容性、系统消息）会先被自动应答掉；答完还挡着才报错。
- 触发弹出的那一次请求查不到：框是在调用过程中弹出来的，所以它会等满超时才失败。
- `EPLAN_TIMEOUT` 的 message 里带引导脚本日志路径（`%LOCALAPPDATA%\eplan-mcp\bootstrap.log`）和 EPLAN 日志位置，重复出现就照这两处查。IPC 与日志已从旧的 `C:\Users\Public\EPLAN\Data\eplan-mcp\` 迁到当前用户目录：升级后要在 EPLAN 里重新注册最新引导脚本（`setup.mjs` / 重跑 install），旧 Public 固定协议不兼容。
- 区分「EPLAN 关掉了」和「被压住」：`workspace {"action":"status"}` 能正常返回说明 EPLAN 还在；它也超时，就是模态框或启动还没完成。

## 打开页面弹「硬件错误:存储器访问受阻」

关键词: 硬件错误, 存储器访问受阻, 弹框, open_page, 卡住, EPLAN 自身报错, 点掉对话框

`workspace {"action":"open_page"}` 有时会让 EPLAN 自己弹一个「错误」框，正文是 **硬件错误:存储器访问受阻**（按钮：确定 / 2..6 / 不再显示此对话框）。

- 这个框是 EPLAN 侧弹的，不是工具在报错；后果很重——模态框占住主线程，之后每个调用都超时。
- 触发它的那次跳页请求会等满超时，因为框在调用过程中才出现，发之前查不到。
- 处理：让用户点掉这个框（或按 Esc），回一句再继续；连续重试只会继续等超时，主动去关 EPLAN 会让用户丢掉没保存的东西。
- 之后每次发请求前都会先发现它，直接返回 `EPLAN_BLOCKED_BY_DIALOG` 并说清是哪个框。

## 参数传了却没生效

关键词: 参数不生效, 传了没生效, 参数名写错, 静默丢字段, schema, zod, 核对参数, project, grid

工具参数在入口处按声明过的字段过滤：参数名写错或漏字段时不会报错，多余的字段被直接丢弃，表现是「传了没生效」。

- 判断顺序：先用 `EplanBridge.exe` 直连喂一次同样的参数。直连生效、走工具不生效，就是参数名或声明少字段，按真实参数名重传。
- 踩过的两个实例：`project` 一度没在声明里，传了 `project:"test"` 仍然操作当前项目；`grid` 一度没在声明里，吸附不生效。
- 入口返回里通常带着这个 action 的必填参数清单，照抄名字比重试省事。

## 切页：只换软件内的当前页

关键词: 切页, 页面跳转, 跳页, open_page, visibleInTitle, visiblePage, PAGE_OPEN_FAILED, 界面没反应, 抢焦点, 前台窗口

- 切页只切 EPLAN 软件内的当前页：不动窗口状态、不抢前台、不最大化。出图不依赖窗口是否可见，所以「画好了」和「界面切过去了」是两件事。
- `open_page` 的 `focus` 默认 `false`；只有用户明确要求「打开给我看」时才传 `true`，那一次才会把窗口提到最前面。
- 成功判定看两处：动作没抛错，且返回的 `visibleInTitle` 为 `true`（窗口标题里出现了目标页名）。
- 动作本身失败返回 `PAGE_OPEN_FAILED`（跳页动作执行异常），没有这个动作返回 `ACTION_MISSING`。这两种都不是重试能过的。
- `visibleInTitle:false` 是「动作执行了，但标题没刷出目标页名」：可能已经切过去只是标题没更新。先 `workspace {"action":"status"}` 看 `visiblePage` 现在是什么，再决定要不要再试一次；两三次都不行就如实说明。
- 卡在模态框或交互命令里时切页不会生效，返回里会带 `blocked:true`，此时图仍然出了可以先看，切页要等用户按 Esc。

## page_inspect 的 view 三档：按问题选一档，别来回横跳

关键词: page_inspect, view, summary, list, full, 三档, 对象清单, 引脚坐标, 计数, objectId, problems, limit, only

`view` 主要控制 `format:"structure"` 三档（默认 `summary`），`image` 下只影响要不要带 functions 列表（见末条）。三档给的东西完全不同，**一个问题只查一档**：

| 想要什么 | 用哪档 | 返回的字段 |
|---|---|---|
| 只要计数 / 这页齐不齐 | `summary`（默认） | `totals`（placements / functions / pins / 各类型数）、`deviceTags`、`topSymbols`、`bounds`、`problems`，约 1~3 KB |
| 对象清单、每个对象的绝对坐标 | `list` | `rows[]`，一行一对象：`{t, x, y, sym, v, pins, id}`，坐标两位小数 |
| 引脚逐点坐标、属性摆放、原始结构 | `full` | `placements[]` 全量（含 `pins[].location`/`direction`、`propertyPlacements`）+ `functions` + `connections` |

- 要 `objectId` 去 `relocate` / `relabel` / `delete_placement`：最省事是 `list` 的 `rows[].id`（`full` 的 `placements[].objectId` 也有，但体积大一个数量级）。
- `summary` 和 `list` 都带 `problems`（每条带 `fix`，照它改）；`full` **不做**几何检查，所以别拿它当验收。
- `list` / `full` 受 `limit` 限（默认 200，最大 500），`only:["Function"]` 之类只在这两档生效；`summary` 忽略这两个参数。
- 引脚坐标的两种来源别混：`full` 给页面上**绝对**坐标，`symbol_catalog{action:"pins"}` 给符号**相对**坐标。判断会不会连红线看绝对坐标。
- 同一页没改过时再查会多一个 `repeat:true`，形状不变；看到它说明不必再查这一页。
- 只要图就别配 `view`：`format:"image"` 默认只回页名 / 图路径 / 尺寸 / 计数 + 一张图，这已经够核对。要连整份 functions 列表一起给才传 `detail:true`（`view:"full"` 在 image 下等效于 `detail:true`）。

## 红线没生成：四步排查

关键词: 红线, 没生成, 引脚对齐, 4 的倍数, 朝向, page_inspect, 连接线缺失, 同一条支路

红线不出现不是缺线，是引脚没摆对。按这个顺序查：

1. `page_inspect {"format":"structure"}` 看两个元件的引脚**绝对坐标**：同一条支路上 X 必须完全相同（竖线），或 Y 相同（横线），并留出空间。
2. 朝向要对：上面那个元件是 `Down`、下面是 `Up`，才是「面对面」；同向的两个引脚不会连。
3. 坐标必须是 4 的倍数。落不到栅格上，EPLAN 不认为它们在同一条线上——用 `layout` + `grid` 摆最省事。
4. `page_inspect {"format":"image"}` 出图确认。红线**不会**出现在 structure 的对象列表里（它是渲染时算出来的），看不到对象不等于没连上。

## 绿色线不是连接线

关键词: 绿色线, 红色线, draw_graphics, 手画线, 连接线, 自动生成, 线色

- 用 `page_edit {"action":"draw_graphics"}` 画出来的线是绿色普通图形图元，没有电气含义。
- 红色线由 EPLAN 根据引脚对齐自动生成，画不出来，只能靠摆位得到。
- 看到绿线就说明走错路了：删掉这些线，改成摆符号让 EPLAN 自己连。

## 图上没字的三种原因

关键词: 没字, 图上空白, 设备标识, showDeviceTag, 文字标注, PropertyPlacement, 渲染不出文字

- 设备标识：`page_edit {"action":"insert_symbol"}` 的 `showDeviceTag` 默认 `true`，会画成文字；设成 `false` 就什么都不画。
- 自定义标注：`page_edit {"action":"draw_graphics"}` 的 `kind:"text"`。
- 属性摆放（PropertyPlacement）：在 2.9 里造得出来、`GetDisplayString()` 也有值，但图上渲染不出来，四种用法都试过。显字只能走上面两条。

## page_edit 的 set_properties 与 box：真实参数

关键词: page_edit, set_properties, box, get, set, select, objectId, deviceTag, 属性名, FUNC_COMMENT, 黑箱, 连接点, pins, from, to, BAD_ARGUMENT, dryRun, ops, 批量

`set_properties` 和 `box` 的字段名是固定的，照下面写，别用空参数去试：

```text
# 读元件属性：page 定位范围，deviceTag 定位对象，get 给属性名数组
{"action":"set_properties","page":"=EB3+ET1/1","select":{"deviceTag":"-QF1"},"get":["FUNC_COMMENT"]}

# 写元件属性：set 是「属性名 → 字符串值」的对象
{"action":"set_properties","page":"=EB3+ET1/1","select":{"deviceTag":"-QF1"},"set":{"FUNC_COMMENT":"主进线"}}

# 黑箱：from 左上角、to 右下角，pins 可选但必须有 deviceTag 才渲染代号
{"action":"box","page":"=EB3+ET1/1","box":{"from":[152,110],"to":[196,204],
  "deviceTag":"-U1","pins":[{"name":"SD","side":"top"},{"name":"PE","side":"bottom"}]}}
```

- `set_properties` 的定位靠 `page` 加 `select.deviceTag`：`page` 把范围收到一页，`deviceTag` 挑出那个元件。
- **只给 `objectId` 或 `index` 定位不到元件**：属性工具只认 `page` / `deviceTag`，这两个字段不参与定位。
- 只给 `page` 时改的是**这一页的页属性**，只给 `project`（或什么都不给）时改的是**项目属性**——都不报错，只是改错了对象。
- 同时给 `page` + `deviceTag` 时 `matched` 会是 2（页对象 + 那个元件），`set` 对两者各写一次：页对象那条通常写不进去，会出现在 `failed` 里，**忽略它**，看元件那条成功了就行。
- `get` 和 `set` **至少要给一个**，两个都不给直接 `BAD_ARGUMENT`：「set_properties 既没给 get 也没给 set」。
- 属性名是 EPLAN 的标识名（`FUNC_COMMENT`、`FUNC_DESCRIPTION` 这类），只认 `Properties.Function` / `FunctionBase` / `Placement` / `Page` / `Project` 里存在的静态名；写不进去会在返回的 `failed` 里逐条给原因，不会静默成功。
- `set_properties` **改不了设备标识**：改标识用 `relabel` 的 `to:"-K2"`。
- `box` 用之前先 `dryRun:true`：返回 `wouldCreate`（框 + 器件标识 + 连接点各算一个），不写盘。
- `box` 的 `pins[].side` 只有 `top` / `bottom` / `left` / `right`，省略按 `top`；`at` 是沿边的位置（上/下边填 x，左/右边填 y），省略则沿边平均分布，所以一般不用给。写成坐标对 `[x,y]` 也收，按所在的边取对应那个分量。
- `box` 的连接点内部按 `SPECIAL` 的 `DCP` 摆，代号写成 `<deviceTag>:<name>`（`-U1:SD`）——所以 `pins` 必须配 `deviceTag`，否则报 `BAD_ARGUMENT`「pins 需要 deviceTag」。
- `box` 的 `from`/`to` 也认平铺写法（直接放顶层），但嵌在 `box:{}` 里更清楚；缺 `page` / `from` / `to` 任一项回 `BAD_ARGUMENT`。
- 对象被别的会话占着（`CLAIMED`）时要接手，`force:true` 必须写在 `page_edit` 的**顶层**：写在 `box:{}` 里不生效，会一直被挡回。
- 一页要连续做几步同类操作时用 `ops:[{action:...},...]` 批量提交：`page` / `project` 在顶层写一次，省的是回合数。中途某步失败会停下并回报全部原因。

## 建页与页名规范

关键词: 建页, page_create, 页名格式, BAD_PAGE_NAME, PAGE_EXISTS, append, 元件摆放, 标注文本, 页名变成 /1

- 一页尽量一次调用：`page_create` 收页面布局（行列）+ 元件清单 + 标注清单，内部逐件摆。比分多次调用省掉的是往返，逐件调用贵在往返而不在机器。
- 页名写成 `=高层功能+安装位置/页号`，例如 `=EB3+ET1/1`；格式不对返回 `BAD_PAGE_NAME`。
- `page_create` 不覆盖已有页，页号重复返回 `PAGE_EXISTS`；要在已有页上接着画就传 `append=true`。
- 页名偶尔会退化成 `/1`（结构属性没落到页上），出现这种情况在创建后再赋一次 `page.Name`。
- 页类型可选 `Schematic` / `Overview` / `Panel` / `SingleLine` / `Fluid`。
- 页名就是 `/5` 这种，**不要加项目名或括注**：`"/5 (JQR2623)"` 会回 `PAGE_NOT_FOUND`（项目已经有单独的 `project` 字段）。页找不到时错误里直接列出这个项目现有的页名，照抄即可，不用再调一次 `pages`。

## 设备标识：EPLAN 的全名带结构前缀

关键词: OBJECT_NOT_FOUND, deviceTag, 设备标识, 连接点, 结构前缀, =+, 高层代号, 位置代号, 定位对象, objectId, OBJECT_AMBIGUOUS, 匹配不到

页上的真实标识是**全名**，前面带着结构代号：`=+-U16:I0.0`（`=` 高层代号、`+` 位置代号，两个都空着就是这个样子）。而图上显示、人嘴里说的是去掉前缀的 `-U16` / `-U16:I0.0`。

- 两种写法现在都能定位（前缀只由 `=` `+` 组成时算匹配），但**报错里给的永远是全名** —— 照 `page_inspect view="list"` 的 `rows[].tag` 抄最稳。
- 器件本体和它的连接点是两个对象：`-U16` 定位本体，`-U16:I0.0` 定位第 0 号连接点。删连接点别写本体的名字。
- 找不到时错误里会列出「长得像的」真实标识，直接挑一个用，别重复提交同一个猜的名字。
- `OBJECT_AMBIGUOUS` 会把命中的对象连同各自的 `objectId` / 坐标一起列出来，从里面挑一个填 `select.objectId`。

## 布局引用写错：报错文本的含义

关键词: BAD_LAYOUT, 布局引用, rows, columns, 下标, 行名, layout 忘了传, 布局报错

这类报错是**好错误**，文本里已经写清原因，照着改就行：

| 报错片段 | 原因 |
|---|---|
| 「没有这个名称。可用的是：…」 | 行名拼错，或 `rows` 是对象却写了数字下标 |
| 「要按下标取（数组），给的是名字」 | `rows` 写成了数组，只能写 `"0"`、`"2"` |
| 「列只能用下标（columns 是数组）」 | `columns` 永远是数组，不能给列起名字 |
| 「用了 "0/bus" 这种布局引用，但没给 layout」 | `layout` 忘了传 |
| 「布局引用要写成 "列/行"」 | 只写了一半，比如 `"bus"` |

同一页里对象形式和数组形式只能选一种，不能混用。

## 导出图变成目录：渲染接口收的是目录

关键词: export, PNG, 目录, 输出路径, GraphicPageEx, 第二个参数, 导出为空, EXPORT_EMPTY

- 渲染接口的第二个参数是**输出目录**，不是文件路径。传 `xxx.png` 时 EPLAN 会把 `xxx.png` 建成一个目录，再把 `<页名>.png` 塞进去。
- 现在按目录传，并用返回值拿真实路径；如果某个 `.png` 又变成目录，先查是不是还有别的地方在拼文件名。
- 导出参数是 `outDir` + `fileName`；没给 `outDir` 时落在项目目录下的 `_eplan_export`，没给 `fileName` 时用「项目名 + 时间戳」。
- 一个文件都没产出会抛 `EXPORT_EMPTY`，先确认页名对、项目已保存。

## 写操作之后要回读真值

关键词: 回读, 看起来成功, 返回值不可信, page_inspect, look, validate, 出图验收, present

- 写操作的返回值不能当成功证据：动作不存在时也可能返回成功、建页成功但渲染是空白、返回文本写着执行成功而实际什么都没变。
- 每个写操作后回读一次：`page_inspect`（对象与坐标）、`look` 或 `present`（出图）、`validate`（版面检查）。这三个本质上都是回读器。
- 出图是唯一「看见了」的证据，比任何返回字段都可靠。渲染宽度默认 2000，可按需加大；白底交付图传 `theme:"light"`。
- `present` 一次做完「切页 + 出图」，返回 jobId；先拿到 jobId 再用 `operation_history {"action":"wait","jobId":...}` 收结果，图片按返回的路径读。等不到结果也不会报错，jobId 保留 15 分钟，期间可以再取。

## 改错了怎么退：操作历史与撤销

关键词: 撤销, 回退, operation_history, operation_rollback, Ctrl+Z 无效, 不可撤销, dryRun, undone, 快照

EPLAN API 的改动**不进图形界面的撤销栈**，Ctrl+Z 对它们无效。唯一的退路是这套工具自己记的操作日志。

- 查：`operation_history` 返回这个项目上真实发生过的写操作（建页、插元件、改属性、画图、删页），最新在前，每条带 `id` / `op` / `page` / `undoable`，还能按页、按 id 过滤。日志在 `%TEMP%\eplan-mcp\ops\<项目名>.jsonl`。
- 撤：`operation_rollback { "operation_id": "op..." }`。

| 操作 | 能撤吗 | 撤了等于 |
|---|---|---|
| `page_create`（新建页） | **能** | 删掉这次建的那页，页里内容一起没 |
| `page_create`（`append=true` 追加到已有页） | 不能 | 撤了会把用户原有的页一起删掉，所以不记回退 |
| `page_edit {"action":"insert_symbol"}`（插元件） | **能** | 删掉这次插入的那个对象 |
| `page_delete`（删页） | 不能 | 删之前没留快照 |
| `page_edit(draw_graphics)`（画图元） | 不能 | 没有可靠的反向操作 |
| `page_edit(set_properties)`（改属性） | 不能 | 现在没记旧值 |

- 撤不了的那几种返回 `undone:false` 加 `reason`，不会假装成功；已经撤过的再撤返回 `alreadyUndone:true` 但什么都不做，避免一次误操作连环删东西。
- 顺序比工具重要：拿不准先 `dryRun` 看会改成什么，动手前先判断这一步能不能退。

## 清理过程页

关键词: 清理, 过程页, page_delete, dryRun, 试画残留, 页树, 删除页

- 试画留下的过程页用 `page_delete` 删掉，它支持 `dryRun`，先看会删掉什么再真删。
- 用户的页树里留一堆 `/2` `/3` `/4` 会很难收拾，试完顺手清掉。
- 删页不可撤销（没留快照），所以 `dryRun` 这一步在删页上比在别处更值。

## 查符号与查库：哪个符号在哪个库

关键词: 符号查不到, symbol_catalog, search, LIBRARY_NOT_FOUND, SYMBOL_NOT_FOUND, symbolLibraries, limit 200, 库名, 引脚查询, DCP, BP, SPECIAL, GB_symbol, 符号库归属, 端子, 中断点

本机已挂五个库：`SPECIAL`、`GB_symbol`、`GB_single_symbol`、`GRAPHICS`、`OS_SYM_ESS`（外加若干 `IEC_*`）。以 `workspace {"action":"status"}` 的 `symbolLibraries` 为准。

| 库 | 内容 | 典型符号 |
|---|---|---|
| `SPECIAL` | 通用节点 / 连接点 / 电位符号 | `CO`、`TLRU`、`TOUR`、`TLRO`、`TOUL`、`CDPST`、**`BP`**、**`DCP`** |
| `GB_symbol` | 国标元件（823 个） | `FA3`、`F1`、`QSF3`、`KM2`、`T11`、`X2` |
| `GB_single_symbol` | 单个元件的独立符号 | 按需查 |
| `GRAPHICS` | 纯图形，不带电气含义 | 示意框 |
| `OS_SYM_ESS` | 系统内置符号 | 按需查 |

- **归属陷阱**（一次会话查了 4 个库才确认）：`DCP`、`BP` 在 **`SPECIAL`**，不在 `GB_symbol`。同类的还有 `CO`、`DC`、`CDPST`。在 `GB_symbol` 里搜 `DCP` / `BP` 会回 `SYMBOL_NOT_FOUND`，不要据此断言「这机器没有 BP」。
- 库名不对 → `LIBRARY_NOT_FOUND`；符号名不对 → `SYMBOL_NOT_FOUND`。两者是不同错误，别混着试。
- 符号名一次没命中就先换库再搜（`SPECIAL` ↔ `GB_symbol`），换完还没有才说明真没有。不要为同一个名字在同一个库里反复搜。
- 一次调用返回上限 200：`limit` 最大 200，超过会被拒；要更多就换更窄的关键词分批查，或用 `offset` 翻页。
- 引脚坐标属于几何，必须实时取：`symbol_catalog {"action":"pins"}`（给相对坐标）。查过的符号会被记下来，但只记「查过」，坐标不落盘。
- `pins` 的 `symbols` 要的是**符号名数组**：`["FA3","TLRU"]`。一次只查一个库，库名整批写一次 `library`。写成 `[{symbol:"BP",library:"SPECIAL"},…]` 也能跑（会取出符号名），但一批跨多个库会被挡回来，得按库分批。
- 中文概念搜不到是正常的：库里没有中文名。`search` 自带一张中文对应表（空开→`FA3`、中断点→`BP`、电源引入→`CDPST`、连接点→`CO`/`TLRU`），命中就直接用 `concepts` 里的结果。
- 表里没有的概念，用 `symbol_catalog {"action":"visual", "symbols":[...]}` 一次画出十几个用眼睛认，比翻全表快一个数量级。

## 经验与符号语义的存法

关键词: 经验, lesson, 只追加, 符号语义, annotate, 几何实时取, 偏好, notes.jsonl, knowledge

- `lesson` 记「这套工具该怎么用」：踩到的坑、验证过的做法、被用户纠正过的判断。只追加不覆盖，读的时候最新在前——一条经验最值钱的部分常常是「当时是这么错的」，覆盖掉错误记录，下一个人还会再错一次。
- 和 `symbol_catalog {"action":"annotate"}` 的分工：`annotate` 记「这个符号是干什么的」，按符号索引，同一个符号再记会覆盖；`lesson` 记怎么用。
- 知识分两层：**语义**（符号干什么，可累积、可覆盖、可落盘）和**几何**（引脚坐标，必须实时取，不落盘）。
- 值得记的是：用户纠正过的判断、参数名或动作名和预期不一样的地方、第一次跑通的做法。一次性的坐标、页名、项目名属于操作历史，不进经验库。
- 最近几条会随工作区状态一起返回，不必特意去翻；`lesson` 直接读写本地文件，EPLAN 没在运行时照样能记、能读。

## 录屏转写与截图产物

关键词: 录屏, video, 讲解转写, 原尺寸截图, 操作步骤, 渲染图路径, %TEMP%, 产物清理

- 录屏是独立的原生能力：一段录屏进去，出来三样东西——原尺寸截图、中文讲解转写、操作步骤列表。
- 它不依赖 EPLAN，也不用先开项目，可以单独验证。
- 渲染图、截图、导出的中间文件都落在 `%TEMP%\eplan-mcp\` 下，可以随系统清理；要交付的图用 `export` 指定 `outDir` 落到项目目录里。
- 摘要写「讲解：失败 … Could not find sherpa-onnx-node」是**本机 DSH 的语音组件缺文件**，不是 EPLAN 的问题，也不是录屏坏了：按图照画就行，不要去修 DSH、不要去找别的转写工具，也不要为此停下等用户。修法是重装（或覆盖安装）DeepSeek Harness，让 `resources\app.asar.unpacked\dsh\node_modules\sherpa-onnx-win-x64\` 下有那五个 dll / node 文件。

## 用户要的页本机没有：建，不要找

关键词: 缺页, 项目不存在, 换项目, 找现成的, 回收站, .edb, .elk, 导出图, 列盘符, 全盘搜, 照抄

- 用户报的项目名不是当前打开的那个，先看 `brief` 给的项目目录及其上一级；那里没有 `.elk` 就是不在这台机器上。
- 这时只有两条路：`create_project` 从零开一个新项目，或者问用户要路径。**没有第三条**。
- 不要做的（2026-11-30 一次真实会话花了 3 分钟、0 张图）：列盘符找「另一个 E: 盘」、全盘搜 `.elk`、翻 `$Recycle.Bin` 里的 `$I/$R` 指针、扒别的项目 `.edb` 里的 `_eplan_export` 图片，指望找一份差不多的照着抄。
- `.edb` 只是**缓存数据库**，`.elk` 才是项目文件；只剩 `.edb` 说明项目已经不在本机了，翻它翻不出可用的项目。
- 少页就是少页：建出来的页自己画，比找来的替身可靠，也不会把别人的参数抄错。

## 卸载与残留数据

关键词: 卸载, 残留, 脚本动作残留, 清理, %LOCALAPPDATA%, 卸载顺序, 换机器前, 经验丢失

- 卸载：profile 里删掉引用并重启，再删安装目录。
- 经验和符号语义**不在**安装目录里，要清掉得另外删 `%LOCALAPPDATA%\eplan-mcp\`（`notes.jsonl`、`preferences.json`、`symbol-usage.json`）。换机器时这份目录值得先备份。
- 渲染图和手册截图在 `%TEMP%\eplan-mcp\`，随系统清理即可。
- 注册进 EPLAN 的动作会随注册留存下来，不影响正常使用（它只在被调用时执行）；要清干净就在 EPLAN 里重新注册一次指向空脚本。
