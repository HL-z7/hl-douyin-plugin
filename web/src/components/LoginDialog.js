/**
 * 登录弹窗：扫码（默认）与粘贴 Cookie 两种方式。
 *
 * 带 accountId 打开 = 重新登录某个旧账号：成功后凭证落到那条记录上，名字与好友不动；
 * 不带 = 添加账号，后端按抖音身份自动认号（认出是旧账号就更新旧账号），认不出才新建，
 * 并在结果里给出「可能是哪个旧账号」的合并提示。
 *
 * 扫码会话的状态机见 lib/login.js 的 getSession：pending → waiting → scanned → confirmed →
 * success / failed / expired / canceled，中途可能进 verify（远程验证链接）或 sms（等验证码）。
 */
import { ref, computed, onBeforeUnmount } from "../../vendor/vue.esm-browser.prod.js"
import { api } from "../api.js"
import { state, toast, accountById } from "../store.js"

const DONE = ["success", "failed", "expired", "canceled"]

export default {
  name: "LoginDialog",
  props: {
    accountId: { type: String, default: "" },
    name: { type: String, default: "" },
  },
  emits: ["close", "done"],
  setup(props, { emit }) {
    const mode = ref("qr")
    const target = computed(() => (props.accountId ? accountById(props.accountId) : null))
    const qrName = ref("")
    const autoSms = ref(false)
    const sid = ref("")
    const s = ref(null)
    const err = ref("")
    const starting = ref(false)
    const sms = ref({ code: "", sending: false, msg: "" })
    const manual = ref({ name: "", cookie: "", saving: false })
    let timer = null

    const allowManual = computed(() => state.config?.security?.allowManualCookie !== false)

    function stop() {
      clearTimeout(timer)
      timer = null
    }

    async function start() {
      err.value = ""
      starting.value = true
      s.value = { status: "pending", message: "正在启动浏览器获取二维码，慢机器上要几十秒…" }
      try {
        const r = await api("/login/qrcode", {
          method: "POST",
          body: { name: target.value ? "" : qrName.value.trim(), accountId: props.accountId, autoSms: autoSms.value },
        })
        sid.value = r.sessionId
        poll()
      } catch (error) {
        err.value = error.message
        s.value = null
      } finally {
        starting.value = false
      }
    }

    /** 每 2 秒查一次。只读内存快照，不碰浏览器 */
    function poll() {
      stop()
      timer = setTimeout(async () => {
        if (!sid.value) return
        try {
          s.value = await api(`/login/qrcode/${sid.value}`)
          if (DONE.includes(s.value.status)) {
            sid.value = ""
            if (s.value.status === "success") toast(s.value.message, "ok", 8000)
            return
          }
        } catch (error) {
          err.value = error.message
          sid.value = ""
          return
        }
        poll()
      }, 2000)
    }

    async function cancel() {
      stop()
      if (sid.value) await api(`/login/qrcode/${sid.value}`, { method: "DELETE" }).catch(() => {})
      sid.value = ""
      s.value = null
    }

    async function submitSms() {
      if (!/\d{4,8}/.test(sms.value.code)) return (sms.value.msg = "请输入短信里的 4~8 位数字")
      sms.value.sending = true
      sms.value.msg = "正在填进页面并提交…"
      try {
        const r = await api(`/login/qrcode/${sid.value}/sms`, { method: "POST", body: { code: sms.value.code } })
        sms.value.msg = r.message
        if (r.ok || !r.retry) sms.value.code = ""
      } catch (error) {
        sms.value.msg = error.message
      } finally {
        sms.value.sending = false
      }
    }

    async function saveManual() {
      const name = target.value ? target.value.name : manual.value.name.trim()
      if (!name) return toast("请填写账号名称", "err")
      if (!manual.value.cookie.trim()) return toast("请粘贴 Cookie", "err")
      manual.value.saving = true
      try {
        const r = await api("/login/manual", {
          method: "POST",
          body: { name, cookie: manual.value.cookie, accountId: props.accountId },
        })
        toast(`已保存「${r.account.name}」，Cookie 已加密落盘`, "ok")
        emit("done", r.account.id)
      } catch (error) {
        toast(error.message, "err", 5000)
      } finally {
        manual.value.saving = false
      }
    }

    async function close() {
      await cancel()
      emit("close")
    }

    function finish() {
      emit("done", s.value?.accountId || "")
    }

    onBeforeUnmount(() => {
      stop()
      // 弹窗被关掉而会话还在：收掉服务器上的浏览器
      if (sid.value) api(`/login/qrcode/${sid.value}`, { method: "DELETE" }).catch(() => {})
    })

    const stepText = computed(() => {
      const st = s.value?.status
      return (
        {
          pending: "① 获取二维码",
          waiting: "② 用抖音 App 扫码",
          scanned: "③ 在手机上点「确认登录」",
          confirmed: "④ 正在取凭证",
          verify: "抖音要求补充验证",
          sms: "抖音要求短信验证",
        }[st] || ""
      )
    })

    return {
      mode, target, qrName, autoSms, sid, s, err, starting, sms, manual, allowManual, stepText,
      start, cancel, submitSms, saveManual, close, finish,
    }
  },
  template: `
<div class="modal-mask" @click.self="close">
  <div class="modal login-modal" role="dialog" aria-modal="true">
    <header class="modal-head">
      <h3>{{ target ? '重新登录「' + target.name + '」' : '添加抖音账号' }}</h3>
      <button class="icon close-x" @click="close">✕</button>
    </header>
    <p v-if="target" class="tip">登录成功后凭证会落到这个账号上，<b>名字、{{ target.targets?.length || 0 }} 个续火好友和模板都保留</b>。请扫这个账号原来登录的那个抖音号。</p>
    <p v-else class="tip">扫码登录后会按抖音身份自动认号：之前登录过的号会直接回到原来的账号（好友配置保留），认不出才新建。</p>

    <div class="seg mt" v-if="allowManual && !s">
      <button :class="{ on: mode === 'qr' }" @click="mode = 'qr'">扫码登录</button>
      <button :class="{ on: mode === 'manual' }" @click="mode = 'manual'">粘贴 Cookie</button>
    </div>

    <template v-if="mode === 'qr'">
      <div v-if="!s" class="login-start">
        <div v-if="!target"><label>账号名称（留空则用抖音昵称）</label><input v-model="qrName" placeholder="可留空" maxlength="40"></div>
        <label class="check mt"><input type="checkbox" v-model="autoSms"> 抖音要短信验证时，自动点「发送验证码」（会真往绑定手机发一条短信）</label>
        <div class="err-text">{{ err }}</div>
        <button class="primary block" :disabled="starting" @click="start">{{ starting ? '启动中…' : '生成二维码' }}</button>
      </div>

      <div v-else class="login-flow">
        <div class="step-line">{{ stepText }}</div>
        <div class="qr-box" v-if="s.qrcode && ['waiting', 'pending', 'scanned'].includes(s.status)">
          <img :src="s.qrcode" class="qr" alt="抖音登录二维码">
          <div v-if="s.status === 'scanned'" class="qr-cover">📱 已扫码，请在手机上确认</div>
        </div>
        <div v-else-if="['pending', 'confirmed'].includes(s.status)" class="spinner-box"><div class="spinner"></div></div>

        <p class="flow-msg" :class="{ 'txt-err': ['failed', 'expired'].includes(s.status), 'txt-ok': s.status === 'success' }">{{ s.message }}</p>

        <div v-if="s.status === 'verify'" class="subpanel">
          <p class="tip">抖音要人在浏览器里过一道验证（滑块 / 短信等）。打开远程操作页面，在里面像操作自己的浏览器一样点、拖、输入，过掉后凭证会自动保存。</p>
          <a v-if="s.verifyUrl" :href="s.verifyUrl" target="_blank" rel="noopener noreferrer" class="btn-link primary">打开远程验证页面 ↗</a>
          <p v-else class="tip">链接已私信发给你。</p>
        </div>

        <div v-if="s.status === 'sms'" class="subpanel">
          <p class="tip">验证码已发到绑定手机，填在这里，插件替你填进页面提交：</p>
          <div class="row">
            <input v-model="sms.code" class="grow code-sm" inputmode="numeric" maxlength="8" placeholder="短信验证码" @keydown.enter="submitSms">
            <button class="primary sm" :disabled="sms.sending" @click="submitSms">提交</button>
          </div>
          <p class="tip">{{ sms.msg }}</p>
        </div>

        <div v-if="s.status === 'success' && s.candidates?.length" class="banner warn">
          这是新建的账号。如果它其实是「{{ s.candidates.map(c => c.name).join('」或「') }}」重新登录，打开它的详情点「并入」即可保留原来的好友配置。
        </div>

        <div class="row end mt">
          <button v-if="sid" class="ghost" @click="cancel">取消登录</button>
          <button v-if="!sid && s.status !== 'success'" class="primary" @click="start">重新开始</button>
          <button v-if="s.status === 'success'" class="primary" @click="finish">完成，去看看</button>
        </div>
      </div>
    </template>

    <template v-else>
      <div v-if="!target"><label>账号名称</label><input v-model="manual.name" placeholder="例如：主号" maxlength="40"></div>
      <label>Cookie</label>
      <textarea v-model="manual.cookie" rows="5" class="mono" placeholder="sessionid=xxx; sessionid_ss=xxx; ... 或 Cookie 导出插件的 JSON 数组"></textarea>
      <p class="tip">浏览器登录抖音 → F12 → Console 执行 <span class="mono">document.cookie</span> 复制结果。粘贴的 Cookie 不含浏览器存储，稳定性不如扫码登录。</p>
      <div class="row end mt"><button class="primary" :disabled="manual.saving" @click="saveManual">{{ manual.saving ? '保存中…' : '导入' }}</button></div>
    </template>
  </div>
</div>
`,
}
