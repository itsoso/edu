import { Link } from 'react-router-dom'

export function PrivacyPage() {
  return (
    <main className="min-h-screen bg-[#f7f6f2] px-4 py-10 text-slate-800">
      <article className="mx-auto max-w-3xl rounded-2xl border border-slate-200 bg-white p-8 shadow-sm space-y-5">
        <div className="text-sm font-semibold text-[#115738]">小趋势 · 学业成长追踪与智能伴学</div>
        <h1 className="text-2xl font-bold text-slate-900">隐私政策</h1>
        <p className="text-xs text-slate-500">生效与更新日期：2026 年 12 月 30 日 · 适用应用：小趋势（life.executor.edu.mobile）</p>
        <p className="text-sm leading-7 text-slate-700">
          小趋势非常重视学生与家长的个人隐私与学习数据安全。我们仅收集提供学业记录与智能伴学所必需的最小信息，不接入第三方广告 SDK，不跨应用追踪，也不出售或出租您的个人数据。
        </p>
        <section className="space-y-2">
          <h2 className="text-base font-semibold text-[#115738]">1. 收集的信息与权限</h2>
          <ul className="list-disc pl-5 text-sm leading-7 text-slate-700 space-y-1">
            <li>账号信息：用户名、昵称、学习阶段或关联统一账号的最小身份标识。</li>
            <li>学习记录：成绩趋势、计划打卡、错题本、试卷与作文图片、练习与讲题记录。</li>
            <li>设备权限（按需请求）：相机（拍照识题与俯拍配对，不拍人脸）、相册、麦克风与端侧语音识别（不保存求助录音）、局域网（同 Wi-Fi 双屏直连）。</li>
          </ul>
        </section>
        <section className="space-y-2">
          <h2 className="text-base font-semibold text-[#115738]">2. AI 处理与隐私边界</h2>
          <ul className="list-disc pl-5 text-sm leading-7 text-slate-700 space-y-1">
            <li>触发识题、批改或伴学启发时，仅将当次题目上下文发送至受控 AI 服务。</li>
            <li>日记与反思正文永不进入 AI 提示词；家长端仅见温和周报，不展示实时伴学画面。</li>
            <li>您可在应用「设置」中随时关闭行为统计、清除行为数据或管理账号。</li>
          </ul>
        </section>
        <section className="space-y-1">
          <h2 className="text-base font-semibold text-[#115738]">3. 联系我们</h2>
          <p className="text-sm text-slate-700">
            如有隐私或数据删除需求，请联系：<a className="text-[#115738] underline" href="mailto:itsoso@126.com">itsoso@126.com</a>
          </p>
        </section>
        <div className="flex gap-4 border-t border-slate-200 pt-4 text-sm">
          <Link to="/support" className="text-[#115738] hover:underline">技术支持</Link>
          <Link to="/" className="text-[#115738] hover:underline">返回小趋势</Link>
        </div>
      </article>
    </main>
  )
}

export function SupportPage() {
  return (
    <main className="min-h-screen bg-[#f7f6f2] px-4 py-10 text-slate-800">
      <article className="mx-auto max-w-3xl rounded-2xl border border-slate-200 bg-white p-8 shadow-sm space-y-5">
        <div className="text-sm font-semibold text-[#115738]">小趋势 · 学业成长追踪与智能伴学</div>
        <h1 className="text-2xl font-bold text-slate-900">技术支持与帮助中心</h1>
        <p className="text-sm leading-7 text-slate-700">
          小趋势支持 iPhone、iPad、Android 与 Web，涵盖今日计划、成绩趋势、扫试卷错题本、类题巩固训练与「下一笔」双屏纸笔伴学。
        </p>
        <section className="space-y-2">
          <h2 className="text-base font-semibold text-[#115738]">常见问题</h2>
          <ul className="list-disc pl-5 text-sm leading-7 text-slate-700 space-y-1">
            <li>网络异常：请在系统「设置 → 小趋势」中允许使用无线局域网与蜂窝数据。</li>
            <li>双屏配对：确保手机与 iPad 在同一 Wi-Fi 下并开启「本地网络」权限，或通过二维码使用云端传输模式。</li>
            <li>隐私控制：在「更多 → 设置」中可随时调整行为记录开关或清除行为数据。</li>
          </ul>
        </section>
        <div className="rounded-xl border border-slate-200 bg-[#f7f6f2] p-4 text-sm text-slate-700">
          技术支持邮箱：<a className="font-medium text-[#115738] underline" href="mailto:itsoso@126.com">itsoso@126.com</a>（2 个工作日内回复）
        </div>
        <div className="flex gap-4 border-t border-slate-200 pt-4 text-sm">
          <Link to="/privacy" className="text-[#115738] hover:underline">隐私政策</Link>
          <Link to="/" className="text-[#115738] hover:underline">返回小趋势</Link>
        </div>
      </article>
    </main>
  )
}
