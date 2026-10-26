/**
 * 控制台入口：挂载根组件。
 *
 * 布局（App.js）：左侧导航 + 右侧内容区，窄屏下导航折成底部标签栏。五个视图：
 *   账号（账号卡片 + 详情抽屉，好友配置在详情里）/ 好友方案 / 私信 / 设置 / 状态。
 * 没有前端路由：视图用 hash（#/accounts 这种）记住，刷新后停在原处；
 * 验证码一键进入的 hash（#ABC123）在 App 启动时先被取走。
 */
import { createApp } from "../vendor/vue.esm-browser.prod.js"
import App from "./App.js"

createApp(App).mount("#app")
