import AVFoundation
import CoreImage
import SwiftUI
import Vision

/// iPhone 17 Pro Max 端侧视觉管道 (100% 本地 Neural Engine, 零云端视频流开销)
/// - 仅开后置主摄, 绝不请求麦克风, 绝不写本地视频文件
/// - 1fps 节流分析: VNDetectHumanHandPoseRequest 检测手部遮挡 + 纸面四点透视校正 + 亮度帧差
/// - 手移开且画面稳定 ≥2 秒才上传最新草稿静帧; 来电/锁屏中断自动通知后端冻结计时
final class CameraPipeline: NSObject, ObservableObject {
    @Published var statusText: String = "等待配对"
    @Published var isHandOccluded: Bool = false
    @Published var isInterrupted: Bool = false
    @Published var isRemotePaused: Bool = false
    @Published var isRemoteEnded: Bool = false
    @Published var activeProblemLabel: String = ""
    @Published var draftSyncCount: Int = 0
    @Published var cleanLocked: Bool = false

    let captureSession = AVCaptureSession()
    private let photoOutput = AVCapturePhotoOutput()
    private let videoOutput = AVCaptureVideoDataOutput()
    private let sessionQueue = DispatchQueue(label: "edu.desk.camera.session")
    private let ciContext = CIContext()

    private var api: DeskAPIClient?
    private var deskSessionId: String?
    private var cameraToken: String?
    private var statusPollTask: Task<Void, Never>?
    private var currentProblemId: String?
    private var lastHandledCommandId: String?

    // 以下状态严格限定在 sessionQueue 内读写，避免与 MainActor 并发竞争
    private var sessionPaused: Bool = false
    private var sessionEnded: Bool = false
    private var sessionHandOccluded: Bool = false
    private var lastSampleTime: TimeInterval = 0
    private var lastIdleTickTime: TimeInterval = 0
    private var prevGridLuma: [Float]?
    private var prevSettledBlocks: [Float]?
    private var darkenedBlockTs: [Int: TimeInterval] = [:]
    private var eraseHistory: [Int: [TimeInterval]] = [:]
    private var stableSeconds: Int = 0
    private var pendingDraftSync: Bool = false
    private var pendingPhotoContinuation: CheckedContinuation<Data?, Never>?
    private var pendingPhotoToken: UUID?

    func configure(api: DeskAPIClient, sessionId: String, token: String) {
        self.api = api
        self.deskSessionId = sessionId
        self.cameraToken = token
        self.isRemoteEnded = false
        self.isRemotePaused = false
        sessionQueue.async { [weak self] in
            self?.sessionEnded = false
            self?.sessionPaused = false
            self?.sessionHandOccluded = false
        }
        setupNotifications()
        startSession()
        startStatusPolling()
    }

    func stop() {
        statusPollTask?.cancel()
        statusPollTask = nil
        NotificationCenter.default.removeObserver(self)
        sessionQueue.async { [weak self] in
            guard let self else { return }
            self.sessionEnded = true
            self.cancelPendingPhotoOnQueue()
            self.captureSession.stopRunning()
        }
    }

    private func cancelPendingPhotoOnQueue() {
        if let cont = self.pendingPhotoContinuation {
            self.pendingPhotoContinuation = nil
            self.pendingPhotoToken = nil
            cont.resume(returning: nil)
        }
    }

    private func resetDiffStateOnQueue() {
        self.prevGridLuma = nil
        self.prevSettledBlocks = nil
        self.darkenedBlockTs.removeAll()
        self.eraseHistory.removeAll()
        self.stableSeconds = 0
        self.pendingDraftSync = false
    }

    /// 每 2.5 秒轮询 iPad 会话状态与远程快门指令: 换题重置、远程拍原题/草稿、暂停静默、结束自动停流
    private func startStatusPolling() {
        statusPollTask?.cancel()
        statusPollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 2_500_000_000)
                guard let self, let api = self.api, let sid = self.deskSessionId, let tok = self.cameraToken else { return }
                do {
                    let st = try await api.fetchCameraStatus(sessionId: sid, token: tok)
                    if st.ended {
                        await MainActor.run {
                            self.isRemoteEnded = true
                            self.statusText = "今晚伴学已结束，摄像头已自动关闭"
                            UIApplication.shared.isIdleTimerDisabled = false
                        }
                        self.stop()
                        return
                    }
                    let problemChanged = (st.problem?.problem_id != nil && st.problem?.problem_id != self.currentProblemId)
                    self.sessionQueue.async { [weak self] in
                        guard let self else { return }
                        self.sessionPaused = st.paused
                        if problemChanged {
                            self.resetDiffStateOnQueue()
                        }
                    }
                    await MainActor.run {
                        self.isRemotePaused = st.paused
                        self.activeProblemLabel = st.problem?.label ?? ""
                        if problemChanged, let pid = st.problem?.problem_id {
                            self.currentProblemId = pid
                            self.cleanLocked = st.problem?.has_clean_frame ?? false
                            self.draftSyncCount = st.problem?.draft_frame_count ?? 0
                            self.statusText = "已切换到 \(st.problem?.label ?? "新题") · 可在 iPad 远程拍原题"
                        }
                    }
                    if !st.paused, let cmd = st.pending_command, cmd.id != self.lastHandledCommandId {
                        self.lastHandledCommandId = cmd.id
                        _ = try? await api.fetchCameraStatus(sessionId: sid, token: tok, ackCmdId: cmd.id)
                        if cmd.action == "capture_clean" {
                            await self.captureCleanProblemFrame()
                        } else if cmd.action == "capture_draft" {
                            await self.captureDraftNow(hasNewStroke: false)
                        } else if cmd.action == "capture_preview" {
                            await self.capturePreviewNow()
                        }
                    }
                } catch DeskAPIError.httpStatus(401, _) {
                    await MainActor.run {
                        self.isRemoteEnded = true
                        self.statusText = "伴学会话已结束，摄像头已自动关闭"
                        UIApplication.shared.isIdleTimerDisabled = false
                    }
                    self.stop()
                    return
                } catch {
                    // 临时网络抖动忽略, 5 秒后重试
                }
            }
        }
    }

    /// T0: 按需拍摄高清静止帧 (自动四点纸面拉直) 并上传给 Qwen 识题 + Gemini 预解
    func captureCleanProblemFrame() async {
        guard let api, let sid = deskSessionId, let tok = cameraToken else { return }
        await MainActor.run { self.statusText = "正在拍高清干净原题…" }
        guard let rawJPEG = await captureStillJPEG() else {
            await MainActor.run { self.statusText = "拍照失败，请确认镜头无遮挡" }
            return
        }
        let deskewed = deskewPaperIfDetected(rawJPEG) ?? rawJPEG
        do {
            _ = try await api.uploadCleanFrame(sessionId: sid, token: tok, jpegData: deskewed)
            sessionQueue.async { [weak self] in self?.resetDiffStateOnQueue() }
            await MainActor.run {
                self.cleanLocked = true
                self.draftSyncCount = 0
                self.statusText = "✓ 干净原题已定格 (T0)，后台预解中"
            }
        } catch {
            await MainActor.run { self.statusText = "原题上传失败：\(error.localizedDescription)" }
        }
    }

    /// 远程取景校准预览帧（零 AI 费用）
    func capturePreviewNow() async {
        guard !isRemotePaused && !isRemoteEnded else { return }
        guard let api, let sid = deskSessionId, let tok = cameraToken else { return }
        guard let rawJPEG = await captureStillJPEG() else { return }
        _ = try? await api.uploadPreviewFrame(sessionId: sid, token: tok, jpegData: rawJPEG)
        await MainActor.run { self.statusText = "✓ 取景预览已回传 iPad" }
    }

    /// 手动或自动同步一张草稿帧
    func captureDraftNow(hasNewStroke: Bool = true) async {
        guard !isRemotePaused && !isRemoteEnded else { return }
        guard let api, let sid = deskSessionId, let tok = cameraToken else { return }
        guard let rawJPEG = await captureStillJPEG() else { return }
        let deskewed = deskewPaperIfDetected(rawJPEG) ?? rawJPEG
        do {
            _ = try await api.uploadDraftFrame(sessionId: sid, token: tok, jpegData: deskewed, hasNewStroke: hasNewStroke)
            await MainActor.run {
                self.draftSyncCount += 1
                self.statusText = "草稿已同步 (\(self.draftSyncCount) 帧)"
            }
        } catch {
            await MainActor.run { self.statusText = "草稿同步暂不可用（可能已暂停）" }
        }
    }

    // MARK: - AVFoundation Session

    private func startSession() {
        sessionQueue.async { [weak self] in
            guard let self else { return }
            self.captureSession.beginConfiguration()
            self.captureSession.sessionPreset = .photo

            guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
                  let input = try? AVCaptureDeviceInput(device: device),
                  self.captureSession.canAddInput(input) else {
                self.captureSession.commitConfiguration()
                DispatchQueue.main.async { self.statusText = "无法访问后置主摄" }
                return
            }

            // 限制预览帧率以降低 2 小时连续运行时的机身发热
            if let _ = try? device.lockForConfiguration() {
                device.activeVideoMinFrameDuration = CMTime(value: 1, timescale: 10)
                device.unlockForConfiguration()
            }

            self.captureSession.addInput(input)

            if self.captureSession.canAddOutput(self.photoOutput) {
                self.captureSession.addOutput(self.photoOutput)
            }
            self.videoOutput.alwaysDiscardsLateVideoFrames = true
            self.videoOutput.setSampleBufferDelegate(self, queue: self.sessionQueue)
            if self.captureSession.canAddOutput(self.videoOutput) {
                self.captureSession.addOutput(self.videoOutput)
            }

            self.captureSession.commitConfiguration()
            self.captureSession.startRunning()
            DispatchQueue.main.async { self.statusText = "后置主摄运行中 · 1fps 本地视觉观察" }
        }
    }

    private func setupNotifications() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleInterrupted),
            name: .AVCaptureSessionWasInterrupted,
            object: captureSession
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleInterruptionEnded),
            name: .AVCaptureSessionInterruptionEnded,
            object: captureSession
        )
    }

    @objc private func handleInterrupted() {
        sessionQueue.async { [weak self] in
            self?.cancelPendingPhotoOnQueue()
        }
        DispatchQueue.main.async {
            self.isInterrupted = true
            self.statusText = "相机被来电或后台中断 · 已冻结判断"
        }
        guard let api, let sid = deskSessionId, let tok = cameraToken else { return }
        Task { await api.sendObservation(sessionId: sid, token: tok, event: "paper_moved") }
    }

    @objc private func handleInterruptionEnded() {
        DispatchQueue.main.async {
            self.isInterrupted = false
            self.statusText = "相机已恢复观察"
        }
        guard let api, let sid = deskSessionId, let tok = cameraToken else { return }
        Task { await api.sendObservation(sessionId: sid, token: tok, event: "visible") }
    }

    private func captureStillJPEG() async -> Data? {
        await withCheckedContinuation { cont in
            sessionQueue.async { [weak self] in
                guard let self, self.captureSession.isRunning, self.pendingPhotoContinuation == nil else {
                    cont.resume(returning: nil)
                    return
                }
                let token = UUID()
                self.pendingPhotoContinuation = cont
                self.pendingPhotoToken = token
                // 5 秒超时兜底，避免底层 delegate 未回调导致 continuation 永久占用
                self.sessionQueue.asyncAfter(deadline: .now() + 5.0) { [weak self] in
                    guard let self, self.pendingPhotoToken == token else { return }
                    self.cancelPendingPhotoOnQueue()
                }
                let settings = AVCapturePhotoSettings(format: [AVVideoCodecKey: AVVideoCodecType.jpeg])
                self.photoOutput.capturePhoto(with: settings, delegate: self)
            }
        }
    }

    // MARK: - Vision Paper Deskew (斜拍 60°~70° 自动透视拉直)

    private func deskewPaperIfDetected(_ jpegData: Data) -> Data? {
        guard let ciImg = CIImage(data: jpegData) else { return nil }
        let req = VNDetectDocumentSegmentationRequest()
        let handler = VNImageRequestHandler(ciImage: ciImg, options: [:])
        guard (try? handler.perform([req])) != nil,
              let obs = req.results?.first,
              obs.confidence > 0.72 else {
            return nil
        }

        let extent = ciImg.extent
        func pt(_ p: CGPoint) -> CIVector {
            CIVector(x: p.x * extent.width, y: p.y * extent.height)
        }
        let corrected = ciImg.applyingFilter("CIPerspectiveCorrection", parameters: [
            "inputTopLeft": pt(obs.topLeft),
            "inputTopRight": pt(obs.topRight),
            "inputBottomLeft": pt(obs.bottomLeft),
            "inputBottomRight": pt(obs.bottomRight),
        ])
        guard let cg = ciContext.createCGImage(corrected, from: corrected.extent) else { return nil }
        return UIImage(cgImage: cg).jpegData(compressionQuality: 0.84)
    }

    // MARK: - 1fps Local Hand Occlusion & Luma Diff

    private func computeLowResGrid(_ pixelBuffer: CVPixelBuffer) -> [Float] {
        let ci = CIImage(cvPixelBuffer: pixelBuffer)
        let scaled = ci.transformed(by: CGAffineTransform(
            scaleX: 48.0 / max(1, ci.extent.width),
            y: 36.0 / max(1, ci.extent.height)
        ))
        var bytes = [UInt8](repeating: 0, count: 48 * 36 * 4)
        ciContext.render(
            scaled,
            toBitmap: &bytes,
            rowBytes: 48 * 4,
            bounds: CGRect(x: 0, y: 0, width: 48, height: 36),
            format: .RGBA8,
            colorSpace: CGColorSpaceCreateDeviceRGB()
        )
        var grid = [Float](repeating: 0, count: 48 * 36)
        for i in 0..<(48 * 36) {
            let b = i * 4
            grid[i] = 0.299 * Float(bytes[b]) + 0.587 * Float(bytes[b + 1]) + 0.114 * Float(bytes[b + 2])
        }
        return grid
    }

    /// 把 48x36 亮度网压缩成 6x4 区域块，用于检测局部暗->亮反复擦改 (非整页光照波动)
    private func computeCoarseBlocks(_ grid: [Float]) -> [Float] {
        let cols = 6, rows = 4
        var sums = [Float](repeating: 0, count: cols * rows)
        var counts = [Float](repeating: 0, count: cols * rows)
        for y in 0..<36 {
            let by = min(rows - 1, (y * rows) / 36)
            for x in 0..<48 {
                let bx = min(cols - 1, (x * cols) / 48)
                let idx = by * cols + bx
                sums[idx] += grid[y * 48 + x]
                counts[idx] += 1
            }
        }
        return zip(sums, counts).map { $1 > 0 ? $0 / $1 : 0 }
    }

    private func detectRepeatedErase(currentGrid: [Float], now: TimeInterval) -> Bool {
        let curBlocks = computeCoarseBlocks(currentGrid)
        defer { prevSettledBlocks = curBlocks }
        guard let prev = prevSettledBlocks, prev.count == curBlocks.count else { return false }

        let deltas = zip(curBlocks, prev).map { $0 - $1 }
        let globalShift = deltas.reduce(0, +) / Float(deltas.count)
        let localized = deltas.filter { abs($0 - globalShift) > 6 }.count
        guard localized >= 1 && localized <= 6 else { return false }

        var repeated = false
        for i in 0..<deltas.count {
            let adj = deltas[i] - globalShift
            if adj < -6 {
                darkenedBlockTs[i] = now
            } else if adj > 6, let lastDark = darkenedBlockTs[i], (now - lastDark) < 120 {
                var hist = (eraseHistory[i] ?? []).filter { (now - $0) < 120 }
                hist.append(now)
                eraseHistory[i] = hist
                if hist.count >= 2 { repeated = true }
            }
        }
        return repeated
    }
}

extension CameraPipeline: AVCapturePhotoCaptureDelegate {
    func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
        let data = (error == nil) ? photo.fileDataRepresentation() : nil
        sessionQueue.async { [weak self] in
            guard let self, let cont = self.pendingPhotoContinuation else { return }
            self.pendingPhotoContinuation = nil
            self.pendingPhotoToken = nil
            cont.resume(returning: data)
        }
    }
}

extension CameraPipeline: AVCaptureVideoDataOutputSampleBufferDelegate {
    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        let now = Date().timeIntervalSince1970
        guard now - lastSampleTime >= 1.0 else { return }
        lastSampleTime = now

        guard !sessionPaused && !sessionEnded,
              let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer),
              let api, let sid = deskSessionId, let tok = cameraToken else { return }

        // 1. Neural Engine 手部遮挡检测
        let handReq = VNDetectHumanHandPoseRequest()
        handReq.maximumHandCount = 2
        let handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer, orientation: .right, options: [:])
        try? handler.perform([handReq])
        let handVisible = !(handReq.results ?? []).isEmpty

        if handVisible {
            stableSeconds = 0
            pendingDraftSync = true
            if !sessionHandOccluded {
                sessionHandOccluded = true
                DispatchQueue.main.async {
                    self.isHandOccluded = true
                    self.statusText = "检测到手部遮挡 · 已冻结停滞判断"
                }
                Task { await api.sendObservation(sessionId: sid, token: tok, event: "hand_occluded") }
            }
            return
        }

        // 2. 低分辨率帧差检测书写推进
        let grid = computeLowResGrid(pixelBuffer)
        if let prev = prevGridLuma, prev.count == grid.count {
            var changed = 0
            for i in 0..<grid.count where abs(grid[i] - prev[i]) > 18 {
                changed += 1
            }
            let ratio = Float(changed) / Float(grid.count)
            if ratio > 0.28 {
                stableSeconds = 0
                pendingDraftSync = true
            } else if ratio > 0.015 {
                stableSeconds = 0
                pendingDraftSync = true
            } else {
                stableSeconds += 1
                if sessionHandOccluded && stableSeconds >= 2 {
                    sessionHandOccluded = false
                    DispatchQueue.main.async {
                        self.isHandOccluded = false
                        self.statusText = "纸面清晰 · 观察中"
                    }
                    Task { await api.sendObservation(sessionId: sid, token: tok, event: "visible") }
                }
                if pendingDraftSync && stableSeconds >= 2 {
                    pendingDraftSync = false
                    let isEraseLoop = detectRepeatedErase(currentGrid: grid, now: now)
                    if isEraseLoop {
                        DispatchQueue.main.async { self.statusText = "检测到局部反复擦改 · 已同步草稿" }
                        Task {
                            await api.sendObservation(sessionId: sid, token: tok, event: "repeated_erase")
                            await self.captureDraftNow(hasNewStroke: false)
                        }
                    } else {
                        Task { await self.captureDraftNow(hasNewStroke: true) }
                    }
                }
            }
        }
        prevGridLuma = grid

        if now - lastIdleTickTime >= 15.0 && !sessionHandOccluded {
            lastIdleTickTime = now
            Task { await api.sendObservation(sessionId: sid, token: tok, event: "idle_tick") }
        }
    }
}
