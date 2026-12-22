## 下一笔 (edu) 已知合理设计（避免误报）

1. **`backend/app.py::require_health_write_origin` 放行 `X-Desk-Device-Token` / `X-Desk-Camera-Token`**：
   - `desk.auto_connect_camera` 与相机推帧端点绝不读取环境 Session Cookie，仅靠请求头内的随机高熵令牌在 `routes/desk.py` 中校验 SHA-256 或会话 `camera_token`，不构成 CSRF 风险。
2. **`backend/desk_store.py` 使用 `/dev/shm/edu_desk_ephemeral.db`**：
   - 刻意将实时纸面帧保存在内存 tmpfs 而非持久化 SQLite，用于隐私隔离与 Gunicorn 多 Worker 共享，非数据丢失缺陷。
3. **`EduDeskCameraModule.mm` 固定锁定 `_photoOutput` 为 `AVCaptureVideoOrientationPortrait`**：
   - 手机水平倒挂在大路灯灯杆上时设备重力传感器会随机跳变；锁定竖屏基准并由 iPad 显式控制 `rotationDeg (0/90/180/270)` 是刻意设计的防乱转机制。
4. **`deploy/testflight.sh` 跳过 `IsXcodeManaged` / `iOS Team ` Profile**：
   - 在无 GUI Xcode 登录的 CLI / Mac Studio 环境中必须使用手动管理的 App Store Distribution Profile 与本地证书 SHA-1 匹配。
