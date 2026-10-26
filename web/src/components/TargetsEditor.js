/**
 * 续火好友编辑器：一行一个好友，主名 / 别名 / 备注分栏编辑，可切到「文本模式」整段粘贴。
 *
 * 结构与后端 SparkTarget 一致（lib/store.js）：`{ name, alias[], note }`。文本模式的每一行
 * 就是 targetText 那套语法（`主名=别名(备注)`），提交时原样交给后端 normalizeTargets 解析，
 * 前端不再自己实现一遍解析规则 —— 只在切回表格模式时做一次轻量拆分用于展示。
 *
 * v-model 绑定的是 targets 数组；`suggestions` 是会话列表里的昵称，点一下加进来。
 */
import { ref, computed, watch } from "../../vendor/vue.esm-browser.prod.js"
import { targetLine } from "../api.js"

/** 与 lib/store.js 的 parseTargetText 同一语法的轻量版，只用于文本 → 表格的展示转换 */
function parseLine(text) {
  let raw = String(text || "").trim()
  if (!raw) return null
  let note = ""
  const bracket = raw.match(/[（(]([^（()）]{1,40})[)）]\s*$/)
  if (bracket) {
    note = bracket[1].trim()
    raw = raw.slice(0, bracket.index).trim()
  } else {
    const bar = raw.match(/[｜|]([^｜|]{1,40})$/)
    if (bar) {
      note = bar[1].trim()
      raw = raw.slice(0, bar.index).trim()
    }
  }
  const parts = raw.split(/\s*=\s*/).map(s => s.trim()).filter(Boolean)
  const name = parts.shift()
  return name ? { name, alias: parts.filter(a => a !== name), note } : null
}

export default {
  name: "TargetsEditor",
  props: {
    modelValue: { type: Array, default: () => [] },
    suggestions: { type: Array, default: () => [] },
  },
  emits: ["update:modelValue"],
  setup(props, { emit }) {
    const mode = ref("table")
    const text = ref("")
    const filter = ref("")
    const rows = ref([])

    const sync = list => {
      rows.value = (list || []).map(t => ({ name: t.name || "", alias: (t.alias || []).join("、"), note: t.note || "" }))
    }
    sync(props.modelValue)
    watch(
      () => props.modelValue,
      v => {
        // 外部替换（套用方案、复制）时同步；自己 emit 回来的不重复处理
        const mine = JSON.stringify(out())
        if (JSON.stringify(v || []) !== mine) sync(v)
      },
      { deep: true }
    )

    function out() {
      return rows.value
        .map(r => ({
          name: r.name.trim(),
          alias: r.alias.split(/[、,，=\s]+/).map(s => s.trim()).filter(Boolean),
          note: r.note.trim(),
        }))
        .filter(r => r.name)
    }
    const emitNow = () => emit("update:modelValue", out())

    function add(name = "") {
      if (name && rows.value.some(r => r.name === name)) return
      rows.value.push({ name, alias: "", note: "" })
      emitNow()
    }
    function remove(i) {
      rows.value.splice(i, 1)
      emitNow()
    }
    function move(i, d) {
      const j = i + d
      if (j < 0 || j >= rows.value.length) return
      const [r] = rows.value.splice(i, 1)
      rows.value.splice(j, 0, r)
      emitNow()
    }

    function toText() {
      text.value = out().map(targetLine).join("\n")
      mode.value = "text"
    }
    function toTable() {
      const list = text.value.split("\n").map(parseLine).filter(Boolean)
      sync(list)
      emitNow()
      mode.value = "table"
    }
    function onText() {
      emit("update:modelValue", text.value.split("\n").map(parseLine).filter(Boolean))
    }

    const existing = computed(() => new Set(rows.value.map(r => r.name)))
    const shownSuggestions = computed(() => {
      const f = filter.value.trim()
      return props.suggestions.filter(n => !f || n.includes(f)).slice(0, 80)
    })

    return { mode, text, rows, filter, existing, shownSuggestions, add, remove, move, toText, toTable, onText, emitNow }
  },
  template: `
<div class="targets">
  <div class="targets-bar">
    <span class="tip">{{ rows.length }} 个好友 · 主名搜不到时按别名依次试，命中后自动把新名提为主名</span>
    <div class="seg">
      <button :class="{ on: mode === 'table' }" @click="mode === 'text' ? toTable() : null">表格</button>
      <button :class="{ on: mode === 'text' }" @click="mode === 'table' ? toText() : null">文本</button>
    </div>
  </div>

  <template v-if="mode === 'table'">
    <div class="t-head"><span>主名（抖音里的备注名/昵称）</span><span>别名（旧昵称，顿号分隔）</span><span>备注（只展示）</span><span></span></div>
    <div v-for="(r, i) in rows" :key="i" class="t-row">
      <input v-model="r.name" placeholder="昵称" @change="emitNow">
      <input v-model="r.alias" placeholder="可留空" @change="emitNow">
      <input v-model="r.note" placeholder="可留空" maxlength="40" @change="emitNow">
      <div class="t-ops">
        <button class="icon" title="上移" @click="move(i, -1)" :disabled="i === 0">↑</button>
        <button class="icon" title="下移" @click="move(i, 1)" :disabled="i === rows.length - 1">↓</button>
        <button class="icon danger-ic" title="删除" @click="remove(i)">✕</button>
      </div>
    </div>
    <button class="ghost sm" @click="add()">＋ 添加一行</button>
  </template>

  <template v-else>
    <textarea v-model="text" class="mono t-text" rows="8" @input="onText"
      placeholder="一行一个：&#10;张三&#10;李四(表妹)&#10;新昵称=旧昵称(同事)"></textarea>
    <p class="tip">写法：<span class="mono">主名</span> · <span class="mono">主名(备注)</span> · <span class="mono">主名=别名=别名2(备注)</span></p>
  </template>

  <div v-if="suggestions.length" class="suggest">
    <div class="suggest-head">
      <span class="tip">会话列表里的好友，点一下加入：</span>
      <input v-model="filter" class="sm-input" placeholder="筛选">
    </div>
    <div class="chips">
      <button v-for="n in shownSuggestions" :key="n" class="chip" :class="{ used: existing.has(n) }" :disabled="existing.has(n) || mode === 'text'" @click="add(n)">{{ n }}</button>
    </div>
  </div>
</div>
`,
}
