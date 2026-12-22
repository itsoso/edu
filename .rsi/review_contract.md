## 下一笔 (edu / EduMobile) 工程与安全审查契约

1. **防泄题底线（T4 红线）**：
   - `backend/desk_models.py` 与 `backend/routes/desk.py` 的两层防泄题守卫（Layer A 规则 + Layer B 独立模型）必须严格 fail-closed：不可用、超时或判定风险时必须回退至预审安全问句，绝不下发 `blueprint`、`internal_solution`、`final_answer_tokens` 或答案步骤。
   - 错题本写入（`finish_desk_problem`）与周末微练（`weekend-drill`）严禁写入或泄露完整解题步骤与最终数值答案。
2. **学生隐私与鉴权边界（T4 红线）**：
   - 所有「下一笔」学生控制与纸面帧接口必须使用 `@student_only`，家长账号访问必须返回 `403`（不得泄露实时草稿、原题帧或逐分钟记录）。
   - 固定灯杆机位令牌（`X-Desk-Device-Token`）仅存 SHA-256 摘要，不得明文落盘或返回摘要；无活跃会话时 `/api/desk/camera/auto-connect` 只能返回 `waiting: true`，绝不私自建会话；解绑必须立即撤销设备令牌与当前会话 `camera_token`。
   - 纸面图片帧仅存 `/dev/shm` 临时内存库，伴学结束/换题/暂停必须清空。
3. **原生 iOS / iPadOS / iPhone Duo 稳定性（T4/T3）**：
   - `AppDelegate.mm` 与 `Info.plist` 必须维持原生 `UIScene` 生命周期（`EduSceneDelegate` + `UIApplicationSceneManifest` + `UIRequiresFullScreen = false`），并在窗口坐标变更时派发 `RCTWindowFrameDidChangeNotification`。
   - `EduDeskCameraModule.mm` 所有 `AVCaptureSession`、帧差、重试与拍照回调状态必须严格归属 `_sessionQueue`，`eventSink` 必须线程安全，超时与中断路径必须清理待决 Promise。
   - 移动端屏内所有页面安全区须兼顾 `left`/`right`（iPhone Duo 非对称侧边安全区），且禁止静默吞错（fake success）或轮询代际竞态。
4. **测试与构建底线**：
   - 严禁通过放宽断言、删除测试来修红；`mobile/package-lock.json` 不得包含内网 npm 源地址；`deploy/testflight.sh` 须保持系统 `/usr/bin/rsync` 优先且通过 `deploy/test_testflight_config.sh`。
