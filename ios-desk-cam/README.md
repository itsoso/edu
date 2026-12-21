# 下一笔 · iPhone 17 Pro Max 原生观察眼 (`ios-desk-cam`)

无任何第三方依赖（纯 SwiftUI + AVFoundation + Apple Vision + CoreImage）。
适合大路灯下每晚 1～2 小时连续俯拍：原生限制预览帧率防发热、Neural Engine 实时检测手部遮挡、60°～70° 斜拍自动四点透视拉直、来电/锁屏自动冻结计时。

> 如果想先零安装体验，直接用 iPhone Safari 打开 `http(s)://<后端或前端地址>/desk/camera?code=XXXXXX` 即可。

## 3 分钟装到自己的 iPhone 17 Pro Max

1. 打开 Xcode → `File > New > Project...` → iOS **App**（Interface: SwiftUI, Language: Swift），命名为 `DeskCam`。
2. 删除模板生成的 `ContentView.swift` 和 `DeskCamApp.swift`，把本目录下的 3 个 `.swift` 文件拖进工程：
   - `DeskCamApp.swift`
   - `CameraPipeline.swift`
   - `DeskAPIClient.swift`
3. 在 Target → **Info** 中添加权限说明：
   - `NSCameraUsageDescription`：`仅用于俯拍数学作业纸面与草稿，不拍人脸，不录视频文件。`
   - `NSLocalNetworkUsageDescription`：`用于将俯拍静帧同步到同一局域网下的学习系统后端。`
   - 若局域网使用 HTTP（非 HTTPS），在 `NSAppTransportSecurity` 中开启 `NSAllowsLocalNetworking = YES`。
4. 用 USB-C 连接 iPhone 17 Pro Max，选择你的 Apple Developer 个人账号签名，点击 Run 即可。
