# 「下一笔 v2.0」初三数学纸笔双屏陪练 — 落地与使用指南

> 整合戴雨森《Super Input》框架、Codex Session 实证与交互原型 (`docs/plans/next-stroke.html`)、以及初三数学高分段止损实践。

## 1. 模型与架构分工（实测对标结论：优先全链路阿里云 TokenPlan `qwen4-max`）

- **初三数学 3 题实盘对标结果**（相似面积比 / 二次函数区间最值 / 圆切线压轴）：
  - **阿里云 TokenPlan `qwen4-max`（首选）**：T0 预解 3/3 正确（均耗 14.1s），Tn 启发 3/3 零泄题（20～24 字，均耗 **3.8s**），且原生支持视觉读题/读草稿，本机局域网与线上环境均可直连、走现有套餐额度。
  - **Google Gemini 4（`gemini-4-neon` + `gemini-4-hydrogen`）**：T0 3/3 正确（均耗 15.1s），Tn 3/3 零泄题（均耗 7.5s）；效果与 `qwen4-max` 基本持平，但赠金额度有限，且私有中转受白名单限制仅生产服务器直连。
  - **阿里云 TokenPlan `glm-5.4`（备选）**：T0/Tn 3/3 正确且零泄题，但思维链偏长（T0 均耗 32.9s，Tn 均耗 17.8s），交互体感略慢。
  - **阿里云 TokenPlan `kimi-k3.1-pro`**：强制要求不传低温参数且单题 T0 超过 60s 超时，不适合实时伴学交互。
- **视觉层 (`backend/desk_models.py::DeskVisionClient`)**
  - `T0 读干净原题`：提取完整题干、负号/上下标/取值范围、几何拓扑与条件区域 `bbox`（严格禁止凭图形外观脑补平行/垂直/等长，屏蔽纸面 Prompt Injection）。
  - `Tn 读草稿演进`：对照干净原图与最近 2 帧草稿，识别已写步骤、图上自画辅助线、反复擦改与抄错符号；遇手部遮挡或模糊先返回澄清问句，不消耗提示次数。
- **推理导学层 (`backend/desk_models.py::DeskSolverClient`)**
  - `T0 异步预解蓝图`：在开题前 4～6 分钟保护期内，在服务端**纯内存**完成严谨验算并抽出 `final_answer_tokens` / `forbidden_constructions`（绝不下发前端、绝不入库、绝不打日志）。
  - `Tn 极简发问`：收到求助时输出唯一 1 句 **≤35 字**问句，最多 **2 条即止**；接近完成时返回 `hold` 把最后一步留给学生。
  - `双层防泄题`：本地确定性规则 + 独立异构模型复审（默认 `DESK_GUARD_MODEL=deepseek-v4.1-flash-1214`）；未通过、超时或未配置时自动降级到预审通用安全问句。

## 2. 后端接口与隐私边界 (`backend/routes/desk.py`)

- 与 `/api/mistakes/scan-solve` 彻底隔离。
- 所有学生控制接口均为 `@student_only`（家长返回 403，无法查看实时画面或逐分钟记录）。
- 暂停、换题、结束会话或超时后立即清空进程内存中的图片与蓝图。
- 仅在学生显式勾选“收入错题本”时写入 `mistakes`（且不自动写入答案与解析）。
- 轻量实验与次日迁移记录持久化在 `desk_problem_logs` 表。

> **部署提示**：双机会话与原图均驻留 Linux 内存盘 `/dev/shm/edu_desk_ephemeral.db`（权限 `0600`，纯 RAM tmpfs、不落磁盘），配合 `deploy/gunicorn.conf.py` 的 `gthread`（`threads = 4`）可安全支持多 worker 与 40s 有界 SSE 自动续连。

## 3. 今晚与周末上桌步骤

1. **配置环境变量**：参考 `deploy/desk-ai.env.example` 将 Qwen 与 Gemini Key 写入 `backend/data/.env`。
2. **启动本地局域网服务**：
   - 后端：`cd backend && python3 app.py`（若需给同 Wi-Fi 的 iPhone/iPad 直接访问，可将 host 设为 `0.0.0.0`，或通过现有 HTTPS 域名访问）。
   - 前端：`cd frontend && npm run dev -- --host`（访问 `http://<本机局域网IP>:5173/desk`）。
3. **双机连接**：
   - **iPad Pro**：登录学生账号 → 进入侧边栏「🖋️ 下一笔」（`/desk`）→ 点击「生成 iPhone 配对码」→ 选题型预设（常规 4/10 分或压轴 6/14 分）开始一题。
   - **iPhone 17 Pro Max**：架在大路灯立柱/桌侧斜上方 60°～70° 只拍纸面 → 用 Safari 打开 `/desk/camera?code=XXXXXX`（或按 `ios-desk-cam/README.md` 装入原生 SwiftUI App）→ 落笔前点「定格干净原题 (T0)」。
4. **两周对照实验**：
   - 前 2 晚先用 `docs/plans/next-stroke.html` 或 `/desk` 仅计时记录基线；
   - 后 8 个上学日交替切 `A 固定时间` 与 `B 纸面进度`，次日在 `/desk` 底部列表完成「第一步独立 ✓ / 整题做对 ✓」迁移打卡。
