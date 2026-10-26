/**
 * 设置：定时续火 / 访问频次 / 私信聊天 / 结果推送 / 渲染与更新。
 *
 * 字段表 SECTIONS 声明式描述每一项（点路径、类型、默认值），表单从配置树铺值、保存时整体
 * 组成 patch 交给 `POST /api/config`（后端 config.setMany）。布尔项缺省时取 def，与旧面板
 * 「x === false ? 关 : 开」的判据一致。push.groups / push.friends 是列表，单独处理。
 */
import { ref, reactive, watch } from "../../vendor/vue.esm-browser.prod.js"
import { api } from "../api.js"
import { state, toast, loadConfig, confirmBox } from "../store.js"
import { chat, resetChat, startPoll } from "../chatState.js"

const SECTIONS = [
  {
    title: "定时续火",
    fields: [
      { key: "spark.enable", label: "启用定时续火", type: "bool", def: true },
      { key: "spark.cron", label: "cron（6 位，秒在最前）", type: "text", def: "0 20 8 * * *", mono: true, hint: "0 20 8 * * * = 每天 08:20:00" },
      { key: "spark.skipIfDone", label: "跳过今日已续火的账号", type: "bool", def: true },
      { key: "spark.headless", label: "无头模式（关掉会弹浏览器窗口）", type: "bool", def: true },
      { key: "spark.minGapMs", label: "好友间隔最小值 (ms)", type: "num", def: 2500, min: 0 },
      { key: "spark.maxGapMs", label: "好友间隔最大值 (ms)", type: "num", def: 6000, min: 0 },
      { key: "spark.yiyanIncludeSource", label: "一言带出处", type: "bool", def: true },
      { key: "spark.messageTemplate", label: "全局消息模板（账号未单独设置时用，空则发一言）", type: "area", def: "", wide: true },
    ],
  },
  {
    title: "访问频次",
    sub: "降低被抖音风控的概率",
    fields: [
      { key: "spark.blockResources", label: "拦截图片/字体/媒体", type: "bool", def: true },
      { key: "spark.blockTracking", label: "拦截埋点与推荐流", type: "bool", def: true },
      { key: "spark.cookieCheckTTL", label: "Cookie 检查缓存 (分钟)", type: "num", def: 30, min: 0, max: 1440 },
      { key: "spark.friendsCacheTTL", label: "会话列表缓存 (分钟)", type: "num", def: 240, min: 0 },
      { key: "spark.browserIdleClose", label: "浏览器空闲关闭 (秒)", type: "num", def: 60, min: 0, max: 3600 },
    ],
  },
  {
    title: "私信聊天",
    fields: [
      { key: "chat.enable", label: "启用私信聊天", type: "bool", def: true },
      { key: "chat.idleCloseSec", label: "空闲自动关闭 (秒)", type: "num", def: 180, min: 30, max: 3600 },
      { key: "chat.pollMs", label: "收消息间隔 (ms)", type: "num", def: 3000, min: 1000, max: 30000 },
      { key: "chat.historyLimit", label: "历史加载条数", type: "num", def: 60, min: 10, max: 500 },
      { key: "chat.maxLength", label: "单条最长 (字)", type: "num", def: 500, min: 1, max: 5000 },
    ],
  },
  {
    title: "结果推送",
    fields: [
      { key: "push.enable", label: "启用推送", type: "bool", def: true },
      { key: "push.target", label: "推送范围", type: "select", def: "both", options: [["both", "群 + 私聊"], ["group", "仅群"], ["friend", "仅私聊"]] },
      { key: "push.mode", label: "推送内容", type: "select", def: "detail", options: [["detail", "详细（逐条列出）"], ["summary", "简要（只报数量）"]] },
      { key: "push.onlyOnFail", label: "仅失败时推送", type: "bool", def: false },
      { key: "push.groups", label: "推送群（每行 机器人QQ:群号，机器人QQ 可省略）", type: "targets", field: "groupId", wide: true },
      { key: "push.friends", label: "推送好友（每行 机器人QQ:QQ号）", type: "targets", field: "userId", wide: true },
    ],
  },
  {
    title: "渲染与更新",
    fields: [
      { key: "render.image", label: "文本渲染成图片", type: "bool", def: true },
      { key: "render.scale", label: "渲染倍率", type: "num", def: 1, min: 0.6, max: 2, step: 0.1 },
      { key: "update.autoRestart", label: "更新后自动重启", type: "bool", def: true },
      { key: "update.logLimit", label: "更新日志条数", type: "num", def: 20, min: 1, max: 100 },
    ],
  },
]

const get = (obj, path) => path.split(".").reduce((n, k) => (n == null ? undefined : n[k]), obj)

function targetsToText(list, field) {
  return (list || [])
    .map(item => (typeof item === "object" ? `${item.botId ? item.botId + ":" : ""}${item[field] ?? item.id ?? ""}` : String(item)))
    .filter(Boolean)
    .join("\n")
}

/** lastIndexOf(":")：botId 可能形如 `qq:12345`，从右边找唯一的分隔点 */
function textToTargets(text, field) {
  return String(text || "")
    .split("\n")
    .map(l => l.trim())
    .filter(Boolean)
    .map(line => {
      const i = line.lastIndexOf(":")
      return i > 0 ? { botId: line.slice(0, i).trim(), [field]: line.slice(i + 1).trim() } : { botId: "", [field]: line }
    })
    .filter(x => x[field])
}

export default {
  name: "SettingsView",
  setup() {
    const form = reactive({})
    const saving = ref(false)
    const dirty = ref(false)
    /** fill 期间的赋值不算用户修改 */
    let filling = false

    function fill() {
      filling = true
      const cfg = state.config || {}
      for (const sec of SECTIONS)
        for (const f of sec.fields) {
          const v = get(cfg, f.key)
          if (f.type === "bool") form[f.key] = f.def ? v !== false : v === true
          else if (f.type === "targets") form[f.key] = targetsToText(v, f.field)
          else form[f.key] = v ?? f.def
        }
      filling = false
      dirty.value = false
    }
    watch(form, () => {
      if (!filling) dirty.value = true
    }, { deep: true, flush: "sync" })
    watch(() => state.config, fill, { immediate: true })

    async function save() {
      const patch = {}
      for (const sec of SECTIONS)
        for (const f of sec.fields) {
          const v = form[f.key]
          if (f.type === "num") patch[f.key] = Number(v) || 0
          else if (f.type === "targets") patch[f.key] = textToTargets(v, f.field)
          else if (f.type === "text") patch[f.key] = String(v || "").trim()
          else patch[f.key] = v
        }
      // 填反的间隔会被后端静默改写成「恒等于最小值」，拦在提交前
      if (patch["spark.minGapMs"] > patch["spark.maxGapMs"]) return toast("好友间隔最小值不能大于最大值", "err")
      if (!patch["spark.cron"]) return toast("cron 表达式不能为空", "err")
      if (!patch["chat.enable"] && chat.accId && !(await confirmBox({ title: "关闭私信聊天", text: "会结束当前正在进行的私信会话。", okText: "关闭" }))) return
      saving.value = true
      try {
        await api("/config", { method: "POST", body: { patch } })
        await loadConfig()
        toast("配置已保存，定时任务已重新注册", "ok")
        chat.pollMs = patch["chat.pollMs"]
        if (!patch["chat.enable"]) resetChat()
        else if (chat.peer) startPoll()
      } catch (error) {
        toast(error.message, "err", 5000)
      } finally {
        saving.value = false
      }
    }

    return { SECTIONS, form, saving, dirty, save, fill, state }
  },
  template: `
<div class="page">
  <header class="page-head">
    <div><h2>设置</h2><p class="tip">保存后立即生效，不用重启。锅巴里改的是同一份配置。</p></div>
    <div class="row">
      <button class="ghost" :disabled="!dirty" @click="fill">撤销</button>
      <button class="primary" :disabled="saving || !dirty" @click="save">{{ saving ? '保存中…' : '保存配置' }}</button>
    </div>
  </header>
  <p v-if="!state.config" class="tip">正在读取配置…</p>
  <section v-for="sec in SECTIONS" :key="sec.title" class="card" v-else>
    <h3>{{ sec.title }}<span class="sp" v-if="sec.sub">{{ sec.sub }}</span></h3>
    <div class="form-grid">
      <div v-for="f in sec.fields" :key="f.key" :class="{ wide: f.wide || f.type === 'area' || f.type === 'targets', 'bool-field': f.type === 'bool' }">
        <label v-if="f.type === 'bool'" class="switch-row">
          <span>{{ f.label }}</span>
          <input type="checkbox" class="switch" v-model="form[f.key]">
        </label>
        <template v-else>
          <label>{{ f.label }}</label>
          <select v-if="f.type === 'select'" v-model="form[f.key]"><option v-for="o in f.options" :key="o[0]" :value="o[0]">{{ o[1] }}</option></select>
          <textarea v-else-if="f.type === 'area'" v-model="form[f.key]" rows="3"></textarea>
          <textarea v-else-if="f.type === 'targets'" v-model="form[f.key]" rows="3" class="mono" placeholder="123456789:987654321"></textarea>
          <input v-else-if="f.type === 'num'" type="number" v-model="form[f.key]" :min="f.min" :max="f.max" :step="f.step || 1">
          <input v-else v-model="form[f.key]" :class="{ mono: f.mono }">
          <p class="tip" v-if="f.hint">{{ f.hint }}</p>
        </template>
      </div>
    </div>
    <p v-if="sec.title === '结果推送'" class="tip">范围选「仅群」时好友列表不会收到，反之同理 —— 这是最常见的「怎么没推送」原因。</p>
  </section>
</div>
`,
}
