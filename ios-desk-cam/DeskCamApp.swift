import AVFoundation
import SwiftUI

@main
struct DeskCamApp: App {
    var body: some Scene {
        WindowGroup {
            DeskCamRootView()
                .preferredColorScheme(.dark)
        }
    }
}

struct CameraPreviewView: UIViewRepresentable {
    let session: AVCaptureSession

    func makeUIView(context: Context) -> PreviewLayerView {
        let view = PreviewLayerView()
        view.previewLayer.session = session
        view.previewLayer.videoGravity = .resizeAspectFill
        return view
    }

    func updateUIView(_ uiView: PreviewLayerView, context: Context) {}
}

final class PreviewLayerView: UIView {
    override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
    var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
}

struct DeskCamRootView: View {
    @AppStorage("desk_server_url") private var serverURL: String = "https://edu.executor.life"
    @State private var pairCode: String = ""
    @State private var pairedSessionId: String?
    @State private var dimOverlay: Bool = false
    @State private var errorMsg: String?
    @State private var busy: Bool = false

    @StateObject private var pipeline = CameraPipeline()

    var body: some View {
        ZStack {
            if pairedSessionId == nil {
                pairFormView
            } else if pipeline.isRemoteEnded {
                endedView
            } else {
                cameraView
            }

            if dimOverlay && pairedSessionId != nil && !pipeline.isRemoteEnded {
                Color.black.opacity(0.96)
                    .ignoresSafeArea()
                    .overlay(
                        VStack(spacing: 10) {
                            Text("🌙 低亮省电观察中")
                                .font(.subheadline)
                                .foregroundColor(Color(white: 0.55))
                            Text(pipeline.statusText)
                                .font(.caption)
                                .foregroundColor(Color(white: 0.4))
                            Text("轻点任意位置唤醒")
                                .font(.caption2)
                                .foregroundColor(Color(white: 0.35))
                        }
                    )
                    .onTapGesture { dimOverlay = false }
            }
        }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
            pipeline.stop()
        }
    }

    private var pairFormView: some View {
        VStack(spacing: 20) {
            Spacer()
            Text("📷").font(.system(size: 42))
            Text("下一笔 · iPhone 观察眼")
                .font(.title2.bold())
            Text("只拍桌面纸笔，不请求麦克风，不录视频文件。\n在 iPad 打开「下一笔」获取 6 位配对码。")
                .font(.footnote)
                .foregroundColor(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal)

            VStack(alignment: .leading, spacing: 12) {
                Text("局域网后端地址").font(.caption).foregroundColor(.secondary)
                TextField("http://192.168.x.x:5060", text: $serverURL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(12)
                    .background(Color(white: 0.12))
                    .cornerRadius(12)

                Text("6 位一次性配对码").font(.caption).foregroundColor(.secondary)
                TextField("如 ABC234", text: $pairCode)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .font(.system(.title3, design: .monospaced).bold())
                    .multilineTextAlignment(.center)
                    .padding(12)
                    .background(Color(white: 0.12))
                    .cornerRadius(12)
            }
            .padding(.horizontal, 24)

            if let errorMsg {
                Text(errorMsg)
                    .font(.caption)
                    .foregroundColor(.red)
                    .padding(.horizontal)
            }

            Button {
                Task { await connect() }
            } label: {
                Text(busy ? "配对中…" : "配对并开启俯拍")
                    .font(.headline)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 14)
                    .background(Color(red: 0.85, green: 0.95, blue: 0.81))
                    .foregroundColor(Color(red: 0.07, green: 0.22, blue: 0.18))
                    .cornerRadius(14)
            }
            .disabled(busy || pairCode.trimmingCharacters(in: .whitespaces).count < 4)
            .padding(.horizontal, 24)

            Spacer()
        }
        .background(Color(red: 0.05, green: 0.13, blue: 0.11).ignoresSafeArea())
    }

    private var endedView: some View {
        VStack(spacing: 16) {
            Spacer()
            Text("🌙").font(.system(size: 46))
            Text("今晚伴学已结束").font(.title3.bold())
            Text("摄像头已自动关闭，所有内存纸面帧已清空。")
                .font(.footnote)
                .foregroundColor(.secondary)
            Button("重新配对新会话") {
                pairedSessionId = nil
                pairCode = ""
                dimOverlay = false
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .background(Color(white: 0.16))
            .cornerRadius(12)
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(red: 0.05, green: 0.13, blue: 0.11).ignoresSafeArea())
    }

    private var cameraView: some View {
        VStack(spacing: 0) {
            ZStack {
                CameraPreviewView(session: pipeline.captureSession)
                VStack {
                    HStack {
                        Text("上方：题干与图形区")
                            .font(.caption2)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(.black.opacity(0.45))
                            .cornerRadius(6)
                        Spacer()
                        if !pipeline.activeProblemLabel.isEmpty {
                            Text(pipeline.activeProblemLabel)
                                .font(.caption2.bold())
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(.black.opacity(0.55))
                                .cornerRadius(6)
                        }
                    }
                    Spacer()
                    HStack {
                        Text("下方：草稿区 · 已同步 \(pipeline.draftSyncCount) 帧")
                            .font(.caption2)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(.black.opacity(0.45))
                            .cornerRadius(6)
                        Spacer()
                    }
                }
                .padding(16)
            }

            VStack(spacing: 12) {
                HStack {
                    Text(pipeline.statusText)
                        .font(.caption)
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                    Spacer()
                    Button("🌙 低亮省电") { dimOverlay = true }
                        .font(.caption)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color(white: 0.18))
                        .cornerRadius(8)
                }

                HStack(spacing: 12) {
                    Button {
                        Task { await pipeline.captureCleanProblemFrame() }
                    } label: {
                        Text(pipeline.cleanLocked ? "📸 重拍干净原题" : "📸 定格干净原题 (T0)")
                            .font(.subheadline.bold())
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 14)
                            .background(Color(red: 0.85, green: 0.95, blue: 0.81))
                            .foregroundColor(Color(red: 0.07, green: 0.22, blue: 0.18))
                            .cornerRadius(14)
                    }

                    Button {
                        Task { await pipeline.captureDraftNow() }
                    } label: {
                        Text("📝 同步草稿")
                            .font(.subheadline.bold())
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 14)
                            .background(Color(red: 0.09, green: 0.24, blue: 0.20))
                            .foregroundColor(.white)
                            .cornerRadius(14)
                    }
                }
            }
            .padding(16)
            .background(Color(red: 0.05, green: 0.13, blue: 0.11))
        }
    }

    private func connect() async {
        busy = true
        errorMsg = nil
        defer { busy = false }
        let api = DeskAPIClient(baseURL: serverURL)
        do {
            let res = try await api.pair(code: pairCode)
            UIApplication.shared.isIdleTimerDisabled = true
            pairedSessionId = res.session_id
            pipeline.configure(api: api, sessionId: res.session_id, token: res.camera_token)
        } catch {
            errorMsg = error.localizedDescription
        }
    }
}
