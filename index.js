/**
 * 插件入口：只做「导入期初始化」与「把 apps/ 下的指令类交给 loader」两件事。
 *
 * 为什么是这个结构：
 * - TRSS-Yunzai 的 loader（框架 lib/plugins/loader.js:58-62）发现插件目录里有 index.js，
 *   就只导入 index.js 并 `continue`，不再扫描其他 .js。所以指令类必须由这里汇总导出。
 * - loader 紧接着（同文件 130 行）执行 `const app = module.apps ? { ...module.apps } : module`，
 *   把导出的 `apps` 摊平当成插件集合。这就是 `index.js + apps/` 模式的约定。
 * - 代价是在 TRSS-Yunzai 上本插件不参与代码热重载：loader 只在逐个扫描 .js 的那条分支里调
 *   `this.watch()`（同文件 73 行），走 index.js 分支时一个 chokidar 监听都不注册。改
 *   lib/*.js 或 apps/*.js 之后必须 `#重启`。（JiuLi 那套框架会热重载代码，且会重新求值嵌套
 *   模块 —— 走下面那段资源交接；但 `bot.yaml → file_watch: false` 时它也不重载。）
 * - 配置文件不在此列，它有两条当场生效的路（见 lib/reload.js）：锅巴 / Web 面板 /
 *   `#抖音设置` 保存时改的是内存里的同一份配置，本来就是即时的；直接改 config/config.yaml
 *   则由下面的 installConfigWatcher() 热重载（fs.watch 事件 + 2 秒轮询；框架关了文件监听时
 *   只剩轮询，照样生效），`#抖音重载` 可手动触发。
 *   只有 web.enable / web.base / web.port 三项例外 —— 路由与监听端口都在导入期定死，
 *   改这三项仍要 `#重启`。spark.headless / spark.browserPath 在下一次启动浏览器时生效
 *   （watchLaunchConfig 会在浏览器空闲时把它关掉）。
 * - Express 路由与定时任务必须在导入期就绪：框架在插件加载完成后才给 Bot.express
 *   追加兜底重定向（框架 lib/bot.js:283，在 PluginsLoader.load() 之后），晚于那一刻挂的
 *   路由会被吃掉；定时任务自己持有 job，锅巴改完 cron 调 scheduler.reschedule()
 *   就能免重启生效。
 * - 退出收尾同理要在导入期挂：它包的是 Bot.restart，而 `#重启` 随时可能来
 *   （见 lib/shutdown.js —— 服务器上重启走 execve，不收就会留下 Chromium）。
 * - 「框架会重新求值整张模块图」的环境（JiuLi 的插件热重载就会，见下）下，导入期建立的
 *   进程级资源会各多一份：定时续火任务、config.yaml 监听、聊天库句柄、可能开着的 Chromium。
 *   旧模块图收不到任何通知，所以用 globalThis 上的握手把资源交出来（takeOverFromPreviousGraph）。
 *   本文件里用 globalThis 而不是模块级变量是有意的：模块级变量在重新求值后就清零了，
 *   新图看不见旧图握着什么。
 *
 * 顶层 await 会算进 loader 的插件加载超时（cfg.bot.plugin_load_timeout，默认 60 秒）。
 */
import fs from "node:fs"
import path from "node:path"
import { pluginRoot, log, toError } from "./lib/util.js"
import { scheduler } from "./lib/scheduler.js"
import { setupWeb } from "./lib/web.js"
import { installShutdownHooks, shutdown } from "./lib/shutdown.js"
import { installConfigWatcher } from "./lib/reload.js"
import { watchLaunchConfig } from "./lib/browser.js"

/**
 * 上一次加载本插件留下的「交还资源」函数（JiuLi 热重载 / 任何会重新求值模块图的框架）。
 *
 * 为什么要这一步：热重载会重新求值 index.js 与它 import 的整张模块图，而 lib/scheduler.js、
 * lib/reload.js 里的 resource 都挂在模块作用域上 —— 新图拿到的是全新的一套，旧图那套
 * （一个已经注册好的 node-schedule 任务、一个还活着的 fs.watch、一个打开的 sqlite 句柄、
 *  可能还开着的 Chromium）依然存在，于是每热重载一次就多一份：定时续火会跑两遍、
 * 配置变更会被处理两次、浏览器进程留在系统里。
 *
 * 交给旧图的 shutdown() 收尾最省事：它本来就是「退出前把定时任务、聊天/登录会话、浏览器、
 * 聊天库依次收干净」的那套代码（lib/shutdown.js），幂等且带超时兜底。TRSS-Yunzai 不热重载，
 * 这个全局量永远是 undefined，等于没有这段代码。
 */
if (typeof globalThis.__hlDouyinHandoff === "function") {
  try {
    await globalThis.__hlDouyinHandoff()
  } catch (error) {
    log("warn", "上一个模块图交还资源失败，继续加载：", toError(error).message)
  }
}

setupWeb()
scheduler.reschedule()
installShutdownHooks()
installConfigWatcher()
// headless / 浏览器路径只在启动 Chromium 时读一次：改了就让下一次启动用新值
const unwatchLaunch = watchLaunchConfig()

// 登记本次加载的「交还资源」入口：下一次热重载会先 await 它
globalThis.__hlDouyinHandoff = () => {
  unwatchLaunch()
  return shutdown("插件热重载，旧模块图交还资源")
}

const appsDir = path.join(pluginRoot, "apps")
const files = fs.existsSync(appsDir) ? fs.readdirSync(appsDir).filter(f => f.endsWith(".js")) : []

// allSettled 而不是 all：一个指令文件语法错误不该让整个插件加载失败，
// 下面的循环会把失败的那个单独报出来，其余照常注册
const loaded = await Promise.allSettled(files.map(file => import(`./apps/${file}`)))

const apps = {}
for (let i = 0; i < files.length; i++) {
  const name = files[i].replace(/\.js$/, "")
  if (loaded[i].status !== "fulfilled") {
    log("error", `载入指令模块失败：${name}`, loaded[i].reason)
    continue
  }
  // 键名 `文件名.导出名`：一个文件可以导出多个插件类，带上文件名前缀保证不撞车。
  // 非类导出（常量、工具函数）由 loader 的 `if (!p?.prototype) return`
  // （框架 lib/plugins/loader.js:151）过滤，这里不必判断 —— 但箭头函数才没有 prototype，
  // 普通 function 会被当成插件类而 new 失败，见 apps/panel.js:262-265 的说明
  for (const [key, value] of Object.entries(loaded[i].value)) apps[`${name}.${key}`] = value
}

export { apps }
